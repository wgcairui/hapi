import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'

/**
 * Serial phone dispatch store.
 *
 * One dedicated `phone_job` table: at most one non-terminal job per session,
 * idempotent create per (session, localId), atomic claim of queued jobs,
 * CAS state moves and expiring, single-use decision codes.
 */

export type PhoneJobState =
    | 'queued'
    | 'running'
    | 'waiting'
    | 'review'
    | 'approved'
    | 'accepting'
    | 'completed'
    | 'failed'
    | 'denied'

export const TERMINAL_STATES: readonly PhoneJobState[] = ['completed', 'failed', 'denied']

const CODE_TTL_MS = 5 * 60 * 1000

/** Marking detail of a waiting job that requires a 决策请求 continue command. */
export const DECISION_PREFIX = '决策请求'

export interface PhoneJob {
    id: string
    session: string
    payload: string
    state: PhoneJobState
    updated: number
    detail: string
    code: string | null
}

interface Row {
    id: string
    session: string
    payload: string
    state: PhoneJobState
    updated: number
    detail: string
    code: string | null
    code_at: number | null
    created: number
}

function toJob(row: Row): PhoneJob {
    return {
        id: row.id,
        session: row.session,
        payload: row.payload,
        state: row.state,
        updated: row.updated,
        detail: row.detail,
        code: row.code,
    }
}

export class PhoneStore {
    private db: Database

    constructor(db: Database) {
        this.db = db
        this.db.run(`
            CREATE TABLE IF NOT EXISTS phone_job (
                id TEXT PRIMARY KEY NOT NULL,
                session TEXT NOT NULL,
                local_id TEXT NOT NULL,
                payload TEXT NOT NULL,
                state TEXT NOT NULL,
                detail TEXT NOT NULL DEFAULT '',
                code TEXT,
                code_at REAL,
                created REAL NOT NULL,
                updated REAL NOT NULL
            )
        `)
        this.db.run(
            'CREATE UNIQUE INDEX IF NOT EXISTS phone_job_session_local ON phone_job (session, local_id)',
        )
        this.db.run('CREATE INDEX IF NOT EXISTS phone_job_session_state ON phone_job (session, state)')
    }

    /** Idempotent per (session, localId); payload conflicts throw; one non-terminal job per session. */
    create(session: string, localId: string, payload: string, now: number): string {
        return this.db.transaction((): string => {
            const existing = this.db
                .query(
                    'SELECT id, payload FROM phone_job WHERE session = ? AND local_id = ?',
                )
                .get(session, localId) as { id: string; payload: string } | null
            if (existing) {
                if (existing.payload !== payload) {
                    throw new Error(`phone_job payload conflict for ${session}/${localId}`)
                }
                return existing.id
            }
            const open = this.db
                .query(
                    `SELECT COUNT(*) AS n FROM phone_job
                     WHERE session = ? AND state NOT IN ('completed', 'failed', 'denied')`,
                )
                .get(session) as { n: number }
            if (open.n > 0) {
                throw new Error(`phone_job: session ${session} already has a non-terminal job`)
            }
            const id = randomUUID()
            this.db
                .query(
                    `INSERT INTO phone_job (id, session, local_id, payload, state, detail, created, updated)
                     VALUES (?, ?, ?, ?, 'queued', '', ?, ?)`,
                )
                .run(id, session, localId, payload, now, now)
            return id
        }).immediate()
    }

    current(session: string): PhoneJob | null {
        const row = this.db
            .query(
                `SELECT id, session, payload, state, updated, detail, code
                 FROM phone_job WHERE session = ? ORDER BY updated DESC, rowid DESC LIMIT 1`,
            )
            .get(session) as Row | null
        return row ? toJob(row) : null
    }

    /** Atomically transition one queued job to running and return it. */
    claim(now: number): PhoneJob | null {
        return this.db.transaction((): PhoneJob | null => {
            const row = this.db
                .query(
                    `SELECT id FROM phone_job WHERE state = 'queued' ORDER BY created ASC, rowid ASC LIMIT 1`,
                )
                .get() as { id: string } | null
            if (!row) return null
            const changed = this.db
                .query(
                    `UPDATE phone_job SET state = 'running', updated = ? WHERE id = ? AND state = 'queued'`,
                )
                .run(now, row.id)
            if (changed.changes !== 1) return null
            return this.get(row.id)
        }).immediate()
    }

    /** CAS move; only allowed while the record is non-terminal. */
    move(id: string, from: string, to: string, detail: string, now: number, code?: string): boolean {
        const changed = this.db
            .query(
                `UPDATE phone_job
                 SET state = ?, detail = ?, updated = ?, code = ?, code_at = ?
                 WHERE id = ? AND state = ? AND state NOT IN ('completed', 'failed', 'denied')`,
            )
            .run(to, detail, now, code ?? null, code !== undefined ? now : null, id, from)
        return changed.changes === 1
    }

    /**
     * Consume a decision code exactly once: waiting + approve/deny, or review + accept.
     * Codes expire after five minutes; replay is rejected (the code is cleared on success).
     */
    decide(
        session: string,
        code: string,
        decision: 'approve' | 'deny' | 'accept',
        now: number,
    ): boolean {
        return this.db.transaction((): boolean => {
            const row = this.db
                .query(
                    `SELECT id, state, code_at, detail FROM phone_job WHERE session = ? AND code = ?`,
                )
                .get(session, code) as { id: string; state: PhoneJobState; code_at: number; detail: string } | null
            if (!row || row.code_at === null) return false
            if (now < row.code_at || now - row.code_at >= CODE_TTL_MS) return false
            let next: PhoneJobState
            if (decision === 'accept') {
                if (row.state !== 'review') return false
                next = 'accepting'
            } else {
                if (row.state !== 'waiting') return false
                if (decision === 'approve' && row.detail.startsWith(DECISION_PREFIX)) return false
                next = decision === 'approve' ? 'approved' : 'denied'
            }
            const changed = this.db
                .query(
                    `UPDATE phone_job SET state = ?, code = NULL, code_at = NULL, updated = ?
                     WHERE id = ? AND state = ? AND code = ?`,
                )
                .run(next, now, row.id, row.state, code)
            return changed.changes === 1
        }).immediate()
    }

    /**
     * 决策请求 continue: atomically verify session + code + TTL + waiting state with a
     * `决策请求` detail, then clear the code, move to approved and store the
     * JSON decision detail. Ordinary write approvals cannot use this path.
     */
    decideContinue(
        session: string,
        code: string,
        model: 'flash' | '5.4',
        note: string,
        now: number,
    ): boolean {
        return this.db.transaction((): boolean => {
            const row = this.db
                .query(
                    `SELECT id, state, detail, code_at FROM phone_job WHERE session = ? AND code = ?`,
                )
                .get(session, code) as {
                id: string
                state: PhoneJobState
                detail: string
                code_at: number
            } | null
            if (!row || row.code_at === null) return false
            if (now < row.code_at || now - row.code_at >= CODE_TTL_MS) return false
            if (row.state !== 'waiting' || !row.detail.startsWith(DECISION_PREFIX)) return false
            const changed = this.db
                .query(
                    `UPDATE phone_job SET state = 'approved', detail = ?, code = NULL, code_at = NULL, updated = ?
                     WHERE id = ? AND state = 'waiting' AND code = ?`,
                )
                .run(JSON.stringify({ model, note }), now, row.id, code)
            return changed.changes === 1
        }).immediate()
    }

    private get(id: string): PhoneJob | null {
        const row = this.db
            .query('SELECT * FROM phone_job WHERE id = ?')
            .get(id) as Row | null
        return row ? toJob(row) : null
    }
}
