/**
 * One-shot in-memory task approval gate for a local trusted operator.
 *
 * A gate is created for a specific (session, task, operation, version) tuple
 * and expires at a fixed wall-clock time. Exactly one successful approval is
 * possible; reason strings never echo raw attempt data.
 */

export interface GateScope {
  session: string;
  task: string;
  operation: string;
  version: string;
}

export interface ApprovalAttempt extends GateScope {
  actor: "operator" | "agent";
  now: number;
}

export interface ApprovalResult {
  ok: boolean;
  reason: string;
}

export interface Gate {
  approve(attempt: ApprovalAttempt): ApprovalResult;
  end(): void;
}

const fields: (keyof GateScope)[] = ["session", "task", "operation", "version"];

function matches(scope: GateScope, attempt: GateScope): boolean {
  for (const f of fields) {
    if (scope[f] !== attempt[f]) return false;
  }
  return true;
}

export function createGate(scope: GateScope, expiresAt: number): Gate {
  scope = { ...scope };
  let ended = false;
  let consumed = false;

  return {
    approve(attempt: ApprovalAttempt): ApprovalResult {
      if (ended) return { ok: false, reason: "gate is closed" };
      if (attempt.actor !== "operator")
        return { ok: false, reason: "approval requires the operator" };
      if (!Number.isFinite(attempt.now) || !Number.isFinite(expiresAt) || attempt.now >= expiresAt)
        return { ok: false, reason: "approval window has expired" };
      if (consumed)
        return { ok: false, reason: "approval already used for this task" };
      if (!matches(scope, attempt))
        return { ok: false, reason: "attempt does not match the approved scope" };
      consumed = true;
      return { ok: true, reason: "approved" };
    },
    end(): void {
      ended = true;
    },
  };
}

export type AgentRole = "implement" | "review" | "plan";

/**
 * Whether a parent agent role may delegate a child agent role.
 * Denies child escalation: a read-only parent (review/plan) can never gain a
 * write child (implement), and a write parent cannot spawn a same-level write
 * child either. Only read-only children are delegable.
 */
export function canDelegate(parent: AgentRole, child: AgentRole): boolean {
  return ["review", "implement", "plan"].includes(parent) && (child === "review" || child === "plan");
}
