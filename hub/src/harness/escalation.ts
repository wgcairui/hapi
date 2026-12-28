import { Database } from "bun:sqlite";

export type EscalationKind = "pass" | "fail" | "business" | "permission";

export type EscalationAction = "retry" | "consult" | "review" | "pause" | "duplicate";

export type EscalationEvent = {
    task: string;
    attempt: string;
    check: string;
    kind: EscalationKind;
    diff: string;
    evidence: string;
    question: string;
};

export type EscalationResult = {
    action: EscalationAction;
    failures: number;
    handoff?: string;
};

const HANDOFF_LIMIT = 8000;

type EventRow = {
    kind: string;
    failures: number;
    handoff: string | null;
};

/**
 * Bounded handoff: each section (scope, diff, evidence, question) is
 * truncated independently so all four survive, total <= HANDOFF_LIMIT.
 */
function buildHandoff(event: EscalationEvent): string {
    const per = Math.floor((HANDOFF_LIMIT - 3) / 4);
    const section = (label: string, value: string) =>
        `${label}: ${value.length > per - label.length - 2 ? value.slice(0, per - label.length - 3) + "…" : value}`;
    return [
        section("scope", `task=${event.task} attempt=${event.attempt} check=${event.check} kind=${event.kind}`),
        section("diff", event.diff),
        section("evidence", event.evidence.slice(-1900)),
        section("question", event.question),
    ].join("\n");
}

/**
 * Durable escalation tracker backed by an append-only SQLite table.
 * State survives restarts.
 *
 * - Each unique (task, attempt, check) is one persisted event; any repeat
 *   observation of the same triple returns `duplicate` unchanged.
 * - Technical failures (`kind: "fail"`) count consecutive failures per
 *   (task, check) across different attempt ids. First → `retry`, second →
 *   one `consult` (with handoff), third+ → `pause`. A `pass` resets the streak.
 * - Business/permission blockers escalate once with a handoff and never
 *   increment the technical failure count.
 */
export class Escalation {
    private db: Database;

    constructor(db: Database) {
        this.db = db;
        db.exec(`CREATE TABLE IF NOT EXISTS escalation_events (
            task TEXT NOT NULL,
            attempt TEXT NOT NULL,
            check_name TEXT NOT NULL,
            kind TEXT NOT NULL,
            failures INTEGER NOT NULL,
            action TEXT NOT NULL,
            handoff TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (task, attempt, check_name)
        )`);
    }

    observe(event: EscalationEvent): EscalationResult {
        return this.db.transaction(() => this.record(event)).immediate();
    }

    private record(event: EscalationEvent): EscalationResult {
        const existing = this.load(event.task, event.attempt, event.check);
        if (existing) {
            // One event per attempt id: re-observation is always a duplicate,
            // even on a first failure or with a changed payload.
            const result: EscalationResult = { action: "duplicate", failures: existing.failures };
            if (existing.handoff) result.handoff = existing.handoff;
            return result;
        }

        if (event.kind === "pass") {
            this.insert(event, 0, "review", null);
            return { action: "review", failures: 0 };
        }

        if (event.kind === "fail") {
            const failures = this.streak(event.task, event.check) + 1;
            const action: EscalationAction = failures >= 3 ? "pause" : failures === 2 ? "consult" : "retry";
            const handoff = action === "retry" ? null : buildHandoff(event);
            this.insert(event, failures, action, handoff);
            const result: EscalationResult = { action, failures };
            if (handoff) result.handoff = handoff;
            return result;
        }

        // Business/permission: escalate once with handoff, outside the budget.
        const action: EscalationAction = "pause";
        const failures = this.streak(event.task, event.check);
        const handoff = buildHandoff(event);
        this.insert(event, failures, action, handoff);
        return { action, failures, handoff };
    }

    /** Consecutive failure count for (task, check); passes reset it to 0. */
    private streak(task: string, check: string): number {
        const row = this.db
            .query("SELECT kind, failures FROM escalation_events WHERE task = ? AND check_name = ? ORDER BY rowid DESC LIMIT 1")
            .get(task, check) as { kind: string; failures: number } | null;
        if (!row) return 0;
        return row.failures;
    }

    private load(task: string, attempt: string, check: string): EventRow | null {
        const stmt = this.db.query(
            "SELECT kind, failures, handoff FROM escalation_events WHERE task = ? AND attempt = ? AND check_name = ?"
        );
        return (stmt.get(task, attempt, check) as EventRow | null) ?? null;
    }

    private insert(event: EscalationEvent, failures: number, action: string, handoff: string | null): void {
        this.db.run(
            `INSERT INTO escalation_events (task, attempt, check_name, kind, failures, action, handoff, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [event.task, event.attempt, event.check, event.kind, failures, action, handoff, Date.now()]
        );
    }
}
