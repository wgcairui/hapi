import { Database } from 'bun:sqlite'

/**
 * Read-only cost summary for a harness task, derived from existing ledger data.
 *
 * What it reports (all observed quantities, never converted to currency):
 * - confirmed model calls: attempts that reached `acked` status
 * - calls per pool: confirmed attempts joined with their dispatch route pool
 * - elapsed time: task creation → last observed ledger activity
 * - per-pool quota movement: first and last observed `remainingPercent` from
 *   dispatch decisions, plus the observed change in percentage points
 *
 * Sensitive fields (session ids, dedup keys, step payloads/results, decision
 * details beyond the quota samples) are deliberately excluded.
 */

export class CostError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'CostError'
    }
}

export interface PoolQuotaObservation {
    pool: string
    /** First observed remaining percentage for this pool on the task. */
    firstPercent: number
    /** Last observed remaining percentage for this pool on the task. */
    lastPercent: number
    /** Observed drop in percentage points (first − last, ≥ 0). */
    observedChangePoints: number
    /** Number of dispatch decisions that carried a quota sample for this pool. */
    samples: number
}

export interface TaskCostReport {
    task: string
    status: string
    /** Confirmed (acked) model calls for this task. */
    callsByModel: Record<string, number>
    confirmedCalls: number
    /** Confirmed calls grouped by dispatch pool. */
    callsByPool: Record<string, number>
    /** Wall-clock span from task creation to the last observed ledger activity. */
    elapsedMs: number | null
    /** Sum of confirmed attempt spans (created → last update). */
    confirmedCallMs: number | null
    /** First/last observed quota change per pool. Absent when no samples exist. */
    quotaObservations: PoolQuotaObservation[]
}

interface TaskRowLite {
    id: string
    status: string
    created_at: number
}

interface AttemptPoolRow {
    model: string | null
    id: string
    pool: string | null
    created_at: number
    updated_at: number
}

interface QuotaSampleRow {
    pool: string
    decision: string
    created_at: number
}

function parseRemainingMap(decision: string): Record<string, number> {
    try {
        const parsed: unknown = JSON.parse(decision)
        if (typeof parsed !== 'object' || parsed === null) return {}
        const map = (parsed as Record<string, unknown>).remainingPercent
        if (typeof map !== 'object' || map === null) return {}
        const valid: Record<string, number> = {}
        for (const [pool, value] of Object.entries(map as Record<string, unknown>)) {
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) {
                valid[pool] = value
            }
        }
        return valid
    } catch {
        return {}
    }
}

/**
 * Build a cost summary for `task` from the ledger database `db`.
 * Throws CostError for unknown tasks; read-only otherwise.
 */
export function taskCost(db: Database, task: string): string {
    const row = db.query<TaskRowLite, [string]>(
        'SELECT id, status, created_at FROM tasks WHERE id = ?'
    ).get(task)
    if (!row) throw new CostError(`Unknown task: ${task}`)

    // Local verification also acknowledges attempts, but has no model route.
    const attempts = db.query<AttemptPoolRow, [string]>(`
        SELECT a.id, r.pool, a.created_at, a.updated_at,
            CASE WHEN json_valid(r.decision) THEN json_extract(r.decision,'$.selected.id') END AS model
        FROM attempts a
        JOIN routes r ON r.attempt_id = a.id
        WHERE a.task_id = ? AND a.status = 'acked'
        ORDER BY a.created_at, a.id
    `).all(task)

    const callsByPool: Record<string, number> = {}
    const callsByModel: Record<string,number> = Object.create(null)
    let confirmedCallMs = 0
    for (const attempt of attempts) {
        if (attempt.pool !== null) callsByPool[attempt.pool] = (callsByPool[attempt.pool] ?? 0) + 1
        if (attempt.model) callsByModel[attempt.model] = (callsByModel[attempt.model] ?? 0) + 1
        confirmedCallMs += Math.max(0, attempt.updated_at - attempt.created_at)
    }

    // Last observed ledger activity: attempt updates and step acceptances.
    const lastAttempt = db.query<{ last: number | null }, [string]>(
        'SELECT MAX(updated_at) AS last FROM attempts WHERE task_id = ?'
    ).get(task)!.last
    const lastAccepted = db.query<{ last: number | null }, [string]>(
        "SELECT MAX(accepted_at) AS last FROM steps WHERE task_id = ? AND accepted_at IS NOT NULL"
    ).get(task)!.last
    const lastActivity = Math.max(lastAttempt ?? 0, lastAccepted ?? 0)
    const elapsedMs = lastActivity > 0 ? lastActivity - row.created_at : null

    // Quota observations recorded in dispatch decisions, ordered as observed.
    const samples = db.query<QuotaSampleRow, [string]>(`
        SELECT r.pool, r.decision, a.created_at
        FROM routes r
        JOIN attempts a ON a.id = r.attempt_id
        WHERE a.task_id = ?
        ORDER BY r.rowid
    `).all(task)

    const byPool = new Map<string, { first: number; last: number; count: number }>()
    for (const sample of samples) {
        for (const [pool, percent] of Object.entries(parseRemainingMap(sample.decision))) {
            const current = byPool.get(pool)
            if (!current) {
                byPool.set(pool, { first: percent, last: percent, count: 1 })
            } else {
                current.last = percent
                current.count += 1
            }
        }
    }

    const quotaObservations: PoolQuotaObservation[] = [...byPool.entries()].map(([pool, s]) => ({
        pool,
        firstPercent: s.first,
        lastPercent: s.last,
        observedChangePoints: Math.max(0, s.first - s.last),
        samples: s.count,
    }))

    const report: TaskCostReport = {
        task: row.id,
        status: row.status,
        callsByModel, confirmedCalls: attempts.length,
        callsByPool,
        elapsedMs,
        confirmedCallMs: attempts.length > 0 ? confirmedCallMs : null,
        quotaObservations,
    }
    return JSON.stringify(report)
}
