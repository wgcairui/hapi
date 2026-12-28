import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Escalation, type EscalationEvent } from "./escalation";

function event(overrides: Partial<EscalationEvent> = {}): EscalationEvent {
    return {
        task: "t1",
        attempt: "a1",
        check: "bun test",
        kind: "fail",
        diff: "- old\n+ new",
        evidence: "test src/x.test.ts failed",
        question: "why does the test fail?",
        ...overrides,
    };
}

function memory(): Database {
    return new Database(":memory:");
}

describe("Escalation.technical failures", () => {
    test("first failure retries, second consults once with handoff, third pauses", () => {
        const e = new Escalation(memory());
        expect(e.observe(event({ attempt: "a1" }))).toEqual({ action: "retry", failures: 1 });

        const second = e.observe(event({ attempt: "a2" }));
        expect(second.action).toBe("consult");
        expect(second.failures).toBe(2);
        expect(second.handoff).toContain("task=t1");
        expect(second.handoff).toContain("attempt=a2");
        expect(second.handoff).toContain("check=bun test");
        expect(second.handoff).toContain("diff: - old\n+ new");
        expect(second.handoff).toContain("evidence: test src/x.test.ts failed");
        expect(second.handoff).toContain("question: why does the test fail?");

        // Duplicate of the same attempt id: always a duplicate, no counter change.
        const dup = e.observe(event({ attempt: "a2" }));
        expect(dup.action).toBe("duplicate");
        expect(dup.failures).toBe(2);
        expect(dup.handoff).toBe(second.handoff);

        const third = e.observe(event({ attempt: "a3", question: "need human decision" }));
        expect(third.action).toBe("pause");
        expect(third.failures).toBe(3);
        expect(third.handoff).toContain("need human decision");

        const dupPause = e.observe(event({ attempt: "a3", question: "need human decision" }));
        expect(dupPause.action).toBe("duplicate");
        expect(dupPause.failures).toBe(3);
    });

    test("duplicate attempt id returns duplicate even on first failure or changed payload", () => {
        const e = new Escalation(memory());
        expect(e.observe(event({ attempt: "a1" }))).toEqual({ action: "retry", failures: 1 });
        const dup = e.observe(event({ attempt: "a1", diff: "changed", question: "changed" }));
        expect(dup.action).toBe("duplicate");
        expect(dup.failures).toBe(1);
        expect(dup.handoff).toBeUndefined();
    });

    test("pass resets the failure counter", () => {
        const e = new Escalation(memory());
        e.observe(event({ attempt: "a1", diff: "d1" }));
        e.observe(event({ attempt: "a2", diff: "d2" })); // consult
        expect(e.observe(event({ attempt: "a3", kind: "pass" }))).toEqual({ action: "review", failures: 0 });
        // Counter was reset: next failure starts over.
        expect(e.observe(event({ attempt: "a4", diff: "d3" }))).toEqual({ action: "retry", failures: 1 });
    });

    test("failures count across different attempt ids grouped by task+check", () => {
        const e = new Escalation(memory());
        e.observe(event({ attempt: "a1", diff: "d1" }));
        // Same payload on a new attempt is a new failure event.
        const second = e.observe(event({ attempt: "a2", diff: "d1", evidence: "new evidence" }));
        expect(second.action).toBe("consult");
        expect(second.failures).toBe(2);
    });

    test("handoff is bounded and retains every section", () => {
        const e = new Escalation(memory());
        e.observe(event({ attempt: "a1", diff: "d1" }));
        const second = e.observe(event({ attempt: "a2", diff: "x".repeat(10000), evidence: "e".repeat(10000) }));
        expect(second.handoff).toBeDefined();
        expect(second.handoff!.length).toBeLessThanOrEqual(8000);
        expect(second.handoff).toContain("scope: task=t1");
        expect(second.handoff).toContain("\ndiff: xxxx");
        expect(second.handoff).toContain("evidence: e");
        expect(second.handoff).toContain("question: why does the test fail?");
    });
});

describe("Escalation.nontechnical blockers", () => {
    test("business blocker pauses with handoff without touching technical budget", () => {
        const e = new Escalation(memory());
        e.observe(event({ attempt: "a1", diff: "d1" })); // technical failures: 1

        const pause = e.observe(event({ attempt: "b1", kind: "business", question: "which plan do we ship?" }));
        expect(pause.action).toBe("pause");
        expect(pause.failures).toBe(1); // unchanged
        expect(pause.handoff).toContain("kind=business");
        expect(pause.handoff).toContain("which plan do we ship?");

        const dup = e.observe(event({ attempt: "b1", kind: "business", question: "which plan do we ship?" }));
        expect(dup.action).toBe("duplicate");
        expect(dup.failures).toBe(1);

        // Technical counter still usable and unaffected by the business blocker.
        expect(e.observe(event({ attempt: "a2", diff: "d2" })).failures).toBe(2);
    });

    test("permission blocker pauses once, retains the streak and costs no retries", () => {
        const e = new Escalation(memory());
        e.observe(event({ attempt: "a1", diff: "d1" }));
        e.observe(event({ attempt: "a2", diff: "d2" }));
        const review = e.observe(event({ attempt: "p1", kind: "permission", question: "may I push to main?" }));
        expect(review.action).toBe("pause");
        expect(review.failures).toBe(2);
        expect(review.handoff).toContain("kind=permission");

        expect(e.observe(event({ attempt: "p1", kind: "permission", question: "may I push to main?" })).action).toBe(
            "duplicate"
        );
        // Waiting for permission must neither consume nor replenish technical attempts.
        expect(e.observe(event({ attempt: "a3", diff: "d1" })).action).toBe("pause");
    });
});

describe("Escalation.persistence", () => {
    test("state survives restart", () => {
        const dir = mkdtempSync(join(tmpdir(), "escalation-"));
        const dbPath = join(dir, "state.db");

        let db = new Database(dbPath)
        const reopen = () => {
            db.close()
            db = new Database(dbPath)
            return new Escalation(db)
        }
        const first = new Escalation(db)
        expect(first.observe(event({ attempt: "a1", diff: "d1" })).action).toBe("retry");


        const second = reopen()
        const consult = second.observe(event({ attempt: "a2", diff: "d1" }));
        expect(consult.action).toBe("consult");
        expect(consult.failures).toBe(2);

        // Restart again: duplicate detection still works, pause state too.
        const third = reopen()
        expect(third.observe(event({ attempt: "a2", diff: "d1" })).action).toBe("duplicate");
        expect(third.observe(event({ attempt: "a3", diff: "d2" })).action).toBe("pause");

        // Pass persists as a reset streak.
        expect(third.observe(event({ attempt: "a4", kind: "pass" })).failures).toBe(0);
        const after = reopen()
        expect(after.observe(event({ attempt: "a5", diff: "d1" })).action).toBe("retry");
        db.close()
        rmSync(dir,{recursive:true,force:true})
    });
});
