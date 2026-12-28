import { randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'

/**
 * Durable ledger for harness tasks, dependent steps and execution attempts.
 *
 * Lives in its own dedicated `bun:sqlite` database file — it never touches the
 * hub's primary database. Core invariants:
 *
 * - Dedup is separate from consumption: `beginAttempt` is idempotent per
 *   `dedupKey`; delivering/consuming a message never advances steps.
 * - Acceptance is explicit: only `acceptStep` marks a step accepted and
 *   unblocks dependents.
 * - Receipts drive recovery: consumed-but-unacked attempts are only re-acked
 *   on recovery, never re-executed; delivered-but-unconsumed attempts are
 *   safe to redeliver (the dedup key guards against duplicates).
 * - Cancellation is terminal: cancelled tasks/steps/attempts reject further
 *   work and late results are ignored; recovery never resurrects them.
 * - Attempts are dynamic: a failed attempt can be retried with a fresh
 *   `dedupKey`, with no bound on the number of attempts per step.
 */

export type TaskStatus = 'running' | 'completed' | 'cancelled'
export type StepStatus = 'ready' | 'accepted' | 'cancelled'
export type AttemptStatus = 'delivered' | 'consumed' | 'acked' | 'cancelled' | 'failed'

export interface Task {
    id: string
    dedupKey: string | null
    status: TaskStatus
    createdAt: number
    cancelledAt: number | null
}

export interface Step {
    id: string
    taskId: string
    key: string
    deps: string[]
    payload: string | null
    status: StepStatus
    result: string | null
    acceptedAt: number | null
}

export interface Attempt {
    id: string
    taskId: string
    stepId: string
    sessionId: string
    dedupKey: string
    status: AttemptStatus
    createdAt: number
    updatedAt: number
}

export interface CreateTaskInput {
    /** Optional idempotency key. Creating twice with the same key returns the existing task. */
    dedupKey?: string
}

export interface AddStepInput {
    key: string
    /** Keys of steps that must be accepted before this one becomes ready. */
    deps?: readonly string[]
    payload?: string
}

export interface BeginAttemptResult {
    attempt: Attempt
    /** True when an attempt with the same dedupKey already existed and was returned unchanged. */
    deduplicated: boolean
}

export interface RecoveryReport {
    /** Attempts delivered but never consumed: safe to redeliver with the same dedupKey. */
    redeliver: Attempt[]
    /** Attempts consumed but never acked: only the acknowledgment needs to be re-sent. */
    reack: Attempt[]
    /** Attempts under cancelled tasks: marked cancelled, must not be continued. */
    cancelled: Attempt[]
}

export class LedgerError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'LedgerError'
    }
}

const SCHEMA_VERSION = 2

interface TaskRow {
    id: string
    dedup_key: string | null
    status: string
    created_at: number
    cancelled_at: number | null
}

interface StepRow {
    id: string
    task_id: string
    key: string
    deps: string
    payload: string | null
    status: string
    result: string | null
    accepted_at: number | null
}

interface AttemptRow {
    id: string
    task_id: string
    step_id: string
    session_id: string
    dedup_key: string
    status: string
    created_at: number
    updated_at: number
}

function parseDeps(raw: string): string[] {
    try {
        const parsed: unknown = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((d): d is string => typeof d === 'string') : []
    } catch {
        return []
    }
}

export class Ledger {
    /** Raw database handle. Public so tests can simulate crash states; do not use in production code paths. */
    readonly db: Database

    constructor(dbPath: string) {
        this.db = new Database(dbPath)
        this.db.exec('PRAGMA busy_timeout = 5000;')
        this.db.exec('PRAGMA journal_mode = WAL;')
        this.db.exec('PRAGMA foreign_keys = ON;')
        this.migrate()
    }

    private migrate(): void {
        const current = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()
        if (current && current.user_version > SCHEMA_VERSION) {
            throw new LedgerError(`Ledger database version ${current.user_version} is newer than supported ${SCHEMA_VERSION}`)
        }
        this.db.transaction(() => {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    dedup_key TEXT UNIQUE,
                    status TEXT NOT NULL DEFAULT 'running',
                    created_at INTEGER NOT NULL,
                    cancelled_at INTEGER
                );
                CREATE TABLE IF NOT EXISTS steps (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id),
                    key TEXT NOT NULL,
                    deps TEXT NOT NULL DEFAULT '[]',
                    payload TEXT,
                    status TEXT NOT NULL DEFAULT 'ready',
                    result TEXT,
                    accepted_at INTEGER,
                    UNIQUE(task_id, key)
                );
                CREATE TABLE IF NOT EXISTS attempts (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id),
                    step_id TEXT NOT NULL REFERENCES steps(id),
                    session_id TEXT NOT NULL,
                    dedup_key TEXT NOT NULL UNIQUE,
                    status TEXT NOT NULL DEFAULT 'delivered',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS routes (
                    attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
                    pool TEXT NOT NULL,
                    decision TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_attempts_step ON attempts(step_id);
                CREATE INDEX IF NOT EXISTS idx_attempts_status ON attempts(status);
                CREATE INDEX IF NOT EXISTS idx_steps_task ON steps(task_id);
            `)
            this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
        })()
    }

    // Serialize the last capacity check across independent terminal workers.
    // Unknown outcomes keep their reservation until explicitly reconciled or cancelled.
    reserve(task: string, key: string, session: string, pool: string, decision: string, available: number, expert: boolean) {
        return this.db.transaction(() => {
            const rows = this.db.query<{pool: string}, []>(
                "SELECT pool FROM routes JOIN attempts ON attempts.id = routes.attempt_id WHERE attempts.status IN ('delivered','consumed')"
            ).all()
            if (rows.length >= 2 || !Number.isFinite(available) ||
                available - rows.filter(r => r.pool === pool).length <= (expert ? 0 : 10)) {
                throw new LedgerError('Waiting for capacity')
            }
            const step = this.getStep(task, key)
            if (!step) throw new LedgerError('Missing step')
            const failures = this.db.query<{ n: number }, [string]>(
                "SELECT COUNT(*) AS n FROM attempts WHERE step_id=? AND status='failed'"
            ).get(step.id)!.n
            const dedup = failures ? step.id + '/' + failures : step.id
            const { attempt, deduplicated } = this.beginAttempt(task, key, session, dedup)
            if (deduplicated) throw new LedgerError('Prior execution requires reconciliation')
            this.db.run('INSERT INTO routes VALUES (?, ?, ?)', [attempt.id, pool, decision])
            return attempt
        }).immediate()
    }

    // Explicit operator reconciliation only after verifying no executor started.
    confirmNotRun(task: string) {
        return this.db.transaction(() => {
            const rows = this.db.query<{id: string}, [string]>(`
                SELECT attempts.id FROM attempts JOIN routes ON attempts.id=routes.attempt_id
                WHERE attempts.task_id=? AND attempts.status='delivered'
                AND json_extract(routes.decision,'$.stopped')='executor-error-or-unconfirmed'
            `).all(task)
            return rows.length === 1 && this.failAttempt(rows[0]!.id)
        }).immediate()
    }

    noteStop(attemptId: string, reason: string) {
        this.db.run("UPDATE routes SET decision=json_set(decision, '$.stopped', ?) WHERE attempt_id=?", [reason, attemptId])
    }

    recordResult(attempt: Attempt, key: string, result: string) {
        this.db.transaction(() => {
            if (this.getStep(attempt.taskId, key)?.id !== attempt.stepId ||
                !this.markConsumed(attempt.id) || !this.ackAttempt(attempt.id) ||
                !this.acceptStep(attempt.taskId, key, result)) throw new LedgerError('Invalid or cancelled result')
        }).immediate()
    }

    complete(task: string): boolean {
        return this.db.run(`UPDATE tasks SET status='completed' WHERE id=? AND status='running'
            AND EXISTS (SELECT 1 FROM steps WHERE task_id=tasks.id AND key='review' AND status='accepted')
            AND NOT EXISTS (SELECT 1 FROM steps WHERE task_id=tasks.id AND status!='accepted')`, [task]).changes === 1
    }

    close(): void {
        this.db.close()
    }

    // ------------------------------------------------------------------ tasks

    createTask(input: CreateTaskInput = {}): Task {
        const dedupKey = input.dedupKey ?? null
        if (dedupKey !== null) {
            const existing = this.db.query<TaskRow, [string]>(
                'SELECT * FROM tasks WHERE dedup_key = ?'
            ).get(dedupKey)
            if (existing) return mapTask(existing)
        }
        const id = randomUUID()
        const now = Date.now()
        this.db.transaction(() => {
            this.db.run(
                'INSERT INTO tasks (id, dedup_key, status, created_at) VALUES (?, ?, ?, ?)',
                [id, dedupKey, 'running', now]
            )
        })()
        return { id, dedupKey, status: 'running', createdAt: now, cancelledAt: null }
    }

    getTask(taskId: string): Task | null {
        const row = this.db.query<TaskRow, [string]>('SELECT * FROM tasks WHERE id = ?').get(taskId)
        return row ? mapTask(row) : null
    }

    cancelTask(taskId: string): boolean {
        const now = Date.now()
        let cancelled = false
        this.db.transaction(() => {
            const task = this.db.query<TaskRow, [string]>('SELECT * FROM tasks WHERE id = ?').get(taskId)
            if (!task) throw new LedgerError(`Unknown task: ${taskId}`)
            if (task.status !== 'running') return
            this.db.run('UPDATE tasks SET status = ?, cancelled_at = ? WHERE id = ?', ['cancelled', now, taskId])
            this.db.run(
                "UPDATE steps SET status = 'cancelled' WHERE task_id = ? AND status = 'ready'",
                [taskId]
            )
            this.db.run(
                "UPDATE attempts SET status = 'cancelled', updated_at = ? WHERE task_id = ? AND status IN ('delivered', 'consumed')",
                [now, taskId]
            )
            cancelled = true
        })()
        return cancelled
    }

    // ------------------------------------------------------------------ steps

    addStep(taskId: string, input: AddStepInput): Step {
        const task = this.getTask(taskId)
        if (!task) throw new LedgerError(`Unknown task: ${taskId}`)
        if (task.status !== 'running') {
            throw new LedgerError(`Task ${taskId} is ${task.status}; steps cannot be added`)
        }
        const existing = this.db.query<StepRow, [string, string]>(
            'SELECT * FROM steps WHERE task_id = ? AND key = ?'
        ).get(taskId, input.key)
        if (existing) return mapStep(existing)
        const deps: string[] = input.deps ? [...input.deps] : []
        const unknown = deps.filter((d) => !this.db.query<{ key: string }, [string, string]>(
            'SELECT key FROM steps WHERE task_id = ? AND key = ?'
        ).get(taskId, d))
        if (unknown.length > 0) {
            throw new LedgerError(`Step ${input.key} depends on unknown steps: ${unknown.join(', ')}`)
        }
        const id = randomUUID()
        this.db.transaction(() => {
            this.db.run(
                'INSERT INTO steps (id, task_id, key, deps, payload, status) VALUES (?, ?, ?, ?, ?, ?)',
                [id, taskId, input.key, JSON.stringify(deps), input.payload ?? null, 'ready']
            )
        })()
        return {
            id,
            taskId,
            key: input.key,
            deps,
            payload: input.payload ?? null,
            status: 'ready',
            result: null,
            acceptedAt: null,
        }
    }

    getStep(taskId: string, key: string): Step | null {
        const row = this.db.query<StepRow, [string, string]>(
            'SELECT * FROM steps WHERE task_id = ? AND key = ?'
        ).get(taskId, key)
        return row ? mapStep(row) : null
    }

    /** Steps whose dependencies are all accepted and that are not yet accepted themselves. */
    listReadySteps(taskId: string): Step[] {
        const rows = this.db.query<StepRow, [string]>(
            'SELECT * FROM steps WHERE task_id = ? ORDER BY rowid'
        ).all(taskId)
        return rows.map(mapStep).filter((step) => {
            if (step.status !== 'ready') return false
            return step.deps.every((dep) => {
                const depStep = this.getStep(taskId, dep)
                return depStep !== null && depStep.status === 'accepted'
            })
        })
    }

    /**
     * Explicit acceptance — the only operation that marks a step accepted and
     * unblocks dependents. Consumption of a message never does this.
     */
    acceptStep(taskId: string, key: string, result?: string): boolean {
        let accepted = false
        this.db.transaction(() => {
            const row = this.db.query<StepRow, [string, string]>(
                'SELECT * FROM steps WHERE task_id = ? AND key = ?'
            ).get(taskId, key)
            if (!row) throw new LedgerError(`Unknown step: ${taskId}/${key}`)
            if (row.status === 'accepted') {
                accepted = true
                return
            }
            if (row.status !== 'ready') return
            for (const dep of parseDeps(row.deps)) {
                const depStep = this.db.query<StepRow, [string, string]>(
                    'SELECT * FROM steps WHERE task_id = ? AND key = ?'
                ).get(taskId, dep)
                if (!depStep || depStep.status !== 'accepted') return
            }
            this.db.run(
                "UPDATE steps SET status = 'accepted', result = COALESCE(?, result), accepted_at = ? WHERE id = ?",
                [result ?? null, Date.now(), row.id]
            )
            accepted = true
        })()
        return accepted
    }

    // ---------------------------------------------------------------- attempts

    beginAttempt(taskId: string, stepKey: string, sessionId: string, dedupKey: string): BeginAttemptResult {
        let result: BeginAttemptResult | null = null
        this.db.transaction(() => {
            const existing = this.db.query<AttemptRow, [string]>(
                'SELECT * FROM attempts WHERE dedup_key = ?'
            ).get(dedupKey)
            if (existing) {
                if (existing.task_id !== taskId || existing.session_id !== sessionId ||
                    existing.step_id !== this.getStep(taskId, stepKey)?.id) throw new LedgerError('Attempt scope mismatch')
                result = { attempt: mapAttempt(existing), deduplicated: true }
                return
            }
            const task = this.db.query<TaskRow, [string]>('SELECT * FROM tasks WHERE id = ?').get(taskId)
            if (!task) throw new LedgerError(`Unknown task: ${taskId}`)
            if (task.status !== 'running') {
                throw new LedgerError(`Task ${taskId} is ${task.status}; attempts cannot begin`)
            }
            const step = this.db.query<StepRow, [string, string]>(
                'SELECT * FROM steps WHERE task_id = ? AND key = ?'
            ).get(taskId, stepKey)
            if (!step) throw new LedgerError(`Unknown step: ${taskId}/${stepKey}`)
            if (step.status !== 'ready') {
                throw new LedgerError(`Step ${taskId}/${stepKey} is ${step.status}; attempts cannot begin`)
            }
            for (const dep of parseDeps(step.deps)) {
                const depStep = this.db.query<StepRow, [string, string]>(
                    'SELECT * FROM steps WHERE task_id = ? AND key = ?'
                ).get(taskId, dep)
                if (!depStep || depStep.status !== 'accepted') {
                    throw new LedgerError(`Step ${taskId}/${stepKey} has unmet dependency: ${dep}`)
                }
            }
            const id = randomUUID()
            const now = Date.now()
            this.db.run(
                "INSERT INTO attempts (id, task_id, step_id, session_id, dedup_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'delivered', ?, ?)",
                [id, taskId, step.id, sessionId, dedupKey, now, now]
            )
            const row = this.db.query<AttemptRow, [string]>('SELECT * FROM attempts WHERE id = ?').get(id)
            result = { attempt: mapAttempt(row!), deduplicated: false }
        })()
        return result!
    }

    /** Records consumption. Never advances steps; ignored on cancelled/terminal attempts. */
    markConsumed(attemptId: string): boolean {
        return this.transitionAttempt(attemptId, 'consumed')
    }

    /** Records the delivery receipt/acknowledgment. Idempotent once acked. */
    ackAttempt(attemptId: string): boolean {
        return this.transitionAttempt(attemptId, 'acked')
    }

    /** Marks an attempt failed. The step stays ready; retry with a fresh dedupKey. */
    failAttempt(attemptId: string): boolean {
        return this.transitionAttempt(attemptId, 'failed')
    }

    private transitionAttempt(attemptId: string, next: AttemptStatus): boolean {
        const now = Date.now()
        let changed = false
        this.db.transaction(() => {
            const current = this.db.query<AttemptRow, [string]>('SELECT * FROM attempts WHERE id = ?').get(attemptId)
            if (!current) throw new LedgerError(`Unknown attempt: ${attemptId}`)
            const allowed = current.status === 'delivered' && next === 'consumed'
                || current.status === 'consumed' && next === 'acked'
                || current.status === 'acked' && next === 'acked'
                || (current.status === 'delivered' || current.status === 'consumed') && next === 'failed'
            if (!allowed) return
            this.db.run('UPDATE attempts SET status = ?, updated_at = ? WHERE id = ?', [next, now, attemptId])
            changed = true
        })()
        return changed
    }

    getAttempt(attemptId: string): Attempt | null {
        const row = this.db.query<AttemptRow, [string]>('SELECT * FROM attempts WHERE id = ?').get(attemptId)
        return row ? mapAttempt(row) : null
    }

    // ---------------------------------------------------------------- recovery

    /**
     * Reconcile in-flight state after a restart:
     * - delivered but unconsumed → redeliver list (same dedupKey, no duplicates)
     * - consumed but unacked → reack list (only the confirmation is missing)
     * - attempts under cancelled tasks → marked cancelled, never continued
     */
    recover(): RecoveryReport {
        const report: RecoveryReport = { redeliver: [], reack: [], cancelled: [] }
        this.db.transaction(() => {
            const now = Date.now()
            const stale = this.db.query<AttemptRow, []>(
                "SELECT * FROM attempts WHERE status IN ('delivered', 'consumed')"
            ).all()
            for (const row of stale) {
                const attempt = mapAttempt(row)
                const task = this.db.query<TaskRow, [string]>('SELECT * FROM tasks WHERE id = ?').get(row.task_id)
                if (!task || task.status === 'cancelled') {
                    this.db.run("UPDATE attempts SET status = 'cancelled', updated_at = ? WHERE id = ?", [now, row.id])
                    report.cancelled.push({ ...attempt, status: 'cancelled' })
                    continue
                }
                if (row.status === 'delivered') {
                    report.redeliver.push(attempt)
                } else {
                    report.reack.push(attempt)
                }
            }
        })()
        return report
    }
}

function mapTask(row: TaskRow): Task {
    return {
        id: row.id,
        dedupKey: row.dedup_key,
        status: row.status as TaskStatus,
        createdAt: row.created_at,
        cancelledAt: row.cancelled_at,
    }
}

function mapStep(row: StepRow): Step {
    return {
        id: row.id,
        taskId: row.task_id,
        key: row.key,
        deps: parseDeps(row.deps),
        payload: row.payload,
        status: row.status as StepStatus,
        result: row.result,
        acceptedAt: row.accepted_at,
    }
}

function mapAttempt(row: AttemptRow): Attempt {
    return {
        id: row.id,
        taskId: row.task_id,
        stepId: row.step_id,
        sessionId: row.session_id,
        dedupKey: row.dedup_key,
        status: row.status as AttemptStatus,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    }
}
