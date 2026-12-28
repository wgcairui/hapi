import { describe, expect, it } from "vitest";
import { canDelegate, createGate, type ApprovalAttempt } from "./approval";

const scope = {
  session: "sess-1",
  task: "task-9",
  operation: "write-file",
  version: "v3",
};

const at = (now = 1000): ApprovalAttempt => ({
  ...scope,
  actor: "operator",
  now,
});

describe("createGate", () => {
  it("approves a matching operator attempt before expiry", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve(at(1500))).toEqual({ ok: true, reason: "approved" });
  });

  it("approves at the last instant before expiry", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve(at(1999)).ok).toBe(true);
  });

  it("rejects expiry and does not consume the gate on expiry", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve(at(2000)).ok).toBe(false);
    expect(gate.approve(at(2001)).ok).toBe(false);
    // still unexpired state; a valid time still works (expiry is only check)
    expect(gate.approve(at(1500)).ok).toBe(true);
  });

  it("rejects each field mismatch without leaking raw values", () => {
    for (const field of ["session", "task", "operation", "version"] as const) {
      const gate = createGate(scope, 2000);
      const res = gate.approve({ ...at(), [field]: "evil\nsecret" });
      expect(res.ok).toBe(false);
      expect(res.reason).not.toContain("evil");
      expect(res.reason).not.toContain(field);
    }
  });

  it("rejects duplicate approvals (one-shot)", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve(at()).ok).toBe(true);
    const second = gate.approve(at());
    expect(second.ok).toBe(false);
    expect(second.reason).not.toContain("sess-1");
  });

  it("failed attempts do not consume the one-shot", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve({ ...at(), actor: "agent" }).ok).toBe(false);
    expect(gate.approve({ ...at(), task: "other" }).ok).toBe(false);
    expect(gate.approve(at()).ok).toBe(true);
  });

  it("rejects non-operator actors", () => {
    const gate = createGate(scope, 2000);
    const res = gate.approve({ ...at(), actor: "agent" });
    expect(res.ok).toBe(false);
    expect(res.reason).not.toContain("agent");
  });

  it("rejects after end()", () => {
    const gate = createGate(scope, 2000);
    gate.end();
    expect(gate.approve(at()).ok).toBe(false);
    gate.end(); // idempotent
    expect(gate.approve(at()).ok).toBe(false);
  });

  it("end() overrides an otherwise valid unconsumed gate", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve({ ...at(), task: "x" }).ok).toBe(false);
    gate.end();
    expect(gate.approve(at()).ok).toBe(false);
  });

  it("expiry is checked before duplicate", () => {
    const gate = createGate(scope, 2000);
    expect(gate.approve(at()).ok).toBe(true);
    const res = gate.approve(at(3000));
    expect(res.ok).toBe(false);
    expect(res.reason).not.toContain("2000");
  });

  it("reason strings never contain scope or attempt data", () => {
    const gate = createGate(scope, 2000);
    const results = [
      gate.approve({ ...at(), session: "leak" }),
      gate.approve(at(9999)),
      gate.approve({ ...at(), actor: "agent" as const }),
      gate.approve(at()),
    ];
    expect(results.at(-1)!.ok).toBe(true); // valid attempt succeeds
    results.pop();
    results.push(gate.approve(at())); // one-shot consumed
    gate.end();
    results.push(gate.approve(at()));
    for (const r of results) {
      expect(r.ok).toBe(false);
      for (const secret of ["sess-1", "task-9", "write-file", "v3", "leak"]) {
        expect(r.reason).not.toContain(secret);
      }
    }
  });

  it("rejects non-finite time values", () => {
    for (const t of [NaN, Infinity, -Infinity]) {
      const expGate = createGate(scope, t);
      const expRes = expGate.approve(at());
      expect(expRes.ok).toBe(false);
      expect(expRes.reason).toBe("approval window has expired");

      const nowGate = createGate(scope, 2000);
      const nowRes = nowGate.approve(at(t));
      expect(nowRes.ok).toBe(false);
      expect(nowRes.reason).toBe("approval window has expired");
    }
  });

  it("mutating the original scope after creation does not change the gate scope", () => {
    const mutable = { ...scope };
    const gate = createGate(mutable, 2000);
    mutable.task = "task-evil";
    // mutated value is rejected; failed attempts do not consume the one-shot
    const res = gate.approve({ ...at(), task: mutable.task });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("attempt does not match the approved scope");
    // snapshot kept: original values still match
    expect(gate.approve(at()).ok).toBe(true);
  });

  it("gates are independent", () => {
    const a = createGate(scope, 2000);
    const b = createGate({ ...scope, task: "task-10" }, 2000);
    expect(a.approve(at()).ok).toBe(true);
    expect(b.approve({ ...at(), task: "task-10" }).ok).toBe(true);
    expect(b.approve({ ...at(), task: "task-10" }).ok).toBe(false);
  });
});

describe("canDelegate", () => {
  it("read-only parents cannot gain a write child", () => {
    expect(canDelegate("review", "implement")).toBe(false);
    expect(canDelegate("plan", "implement")).toBe(false);
  });

  it("write parent cannot spawn same-level write child", () => {
    expect(canDelegate("implement", "implement")).toBe(false);
  });

  it("read-only children are delegable from any parent", () => {
    expect(canDelegate("implement", "review")).toBe(true);
    expect(canDelegate("implement", "plan")).toBe(true);
    expect(canDelegate("review", "review")).toBe(true);
    expect(canDelegate("review", "plan")).toBe(true);
    expect(canDelegate("plan", "review")).toBe(true);
    expect(canDelegate("plan", "plan")).toBe(true);
  });
});
