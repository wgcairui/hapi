/**
 * Task role/risk/quota-aware dispatch router (plan task C3, #11).
 *
 * Deterministic candidate ordering (pool, then id). Selection rules:
 * - Candidates must be authorized, not auth-disabled, not missing, and carry the requested role.
 * - Non-expert dispatch never consumes a pool's reserved quota (remaining <= reserveFraction).
 * - "limited" reports put the candidate on cooldown; while the highest-priority eligible
 *   candidate is cooling down there is no immediate fallback (delay, not switch).
 * - "auth" reports permanently disable the candidate's credentials.
 * - "exhausted" reports (or remaining <= 0) exhaust the whole pool until `remaining`
 *   observes a positive value again (refresh); exhausted pools fall through to the next
 *   same-capability candidate.
 * - "missing" reports and effective-model mismatches hard-stop the router: no further
 *   silent re-selection until an explicit `reset()`.
 */

export type Candidate = {
    priority?: number;
    id: string;
    pool: string;
    roles: string[];
    authorized: boolean;
};

export type DispatchOutcome = "auth" | "limited" | "exhausted" | "missing" | "success";

export type RouterChoice = {
    selected?: Candidate;
    reason: string;
    candidates: string[];
};

export type RouterEvent = {
    at: number;
    kind: "choose" | "report";
    candidateId?: string;
    role?: string;
    reason?: string;
    effective?: string;
};

export type RouterOptions = {
    /** Remaining quota at or below this value is off-limits for non-expert dispatch. */
    reserveFraction?: number;
    /** Cooldown applied to a candidate after a "limited" report. */
    limitedCooldownMs?: number;
    /** Maximum number of events retained in history. */
    historyLimit?: number;
};

interface CandidateState {
    authFailed: boolean;
    missing: boolean;
    limitedUntil: number | null;
    lastEffective: string | null;
}

const DEFAULTS = {
    reserveFraction: 0.1,
    limitedCooldownMs: 60_000,
    historyLimit: 200,
} as const;

function compareCandidates(a: Candidate, b: Candidate): number {
    if ((a.priority ?? 1) !== (b.priority ?? 1)) return (a.priority ?? 1) - (b.priority ?? 1);
    if (a.pool !== b.pool) return a.pool < b.pool ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
}

export class Router {
    private readonly reserveFraction: number;
    private readonly limitedCooldownMs: number;
    private readonly historyLimit: number;
    private readonly states = new Map<string, CandidateState>();
    private readonly disabledPools = new Set<string>();
    private readonly exhaustedPools = new Set<string>();
    private haltReason: string | null = null;
    private readonly events: RouterEvent[] = [];
    private lastChoice: RouterChoice | null = null;

    constructor(options: RouterOptions = {}) {
        this.reserveFraction = options.reserveFraction ?? DEFAULTS.reserveFraction;
        this.limitedCooldownMs = options.limitedCooldownMs ?? DEFAULTS.limitedCooldownMs;
        this.historyLimit = options.historyLimit ?? DEFAULTS.historyLimit;
    }

    choose(
        role: string,
        candidates: Candidate[],
        now: number,
        remaining: (pool: string) => number | null,
        expert: boolean,
    ): RouterChoice {
        const choice = this.computeChoice(role, candidates, now, remaining, expert);
        this.lastChoice = choice;
        this.push({
            at: now,
            kind: "choose",
            role,
            reason: choice.reason,
            candidateId: choice.selected?.id,
        });
        return choice;
    }

    report(candidate: Candidate, result: DispatchOutcome, now: number, effective?: string): void {
        const state = this.state(candidate.id);
        switch (result) {
            case "auth":
                this.disabledPools.add(candidate.pool);
                state.authFailed = true;
                break;
            case "limited":
                state.limitedUntil = now + this.limitedCooldownMs;
                break;
            case "exhausted":
                this.exhaustedPools.add(candidate.pool);
                break;
            case "missing":
                state.missing = true;
                if (this.haltReason === null) this.haltReason = `missing:${candidate.id}`;
                break;
            case "success":
                if (effective !== undefined && effective !== candidate.id) {
                    if (this.haltReason === null) {
                        this.haltReason = `mismatch:${candidate.id}->${effective}`;
                    }
                } else {
                    state.limitedUntil = null;
                    state.lastEffective = effective ?? candidate.id;
                    this.exhaustedPools.delete(candidate.pool);
                }
                break;
        }
        this.push({
            at: now,
            kind: "report",
            candidateId: candidate.id,
            reason: result,
            effective,
        });
    }

    /** Current hard-stop reason, or null when dispatching is allowed. */
    get halted(): string | null {
        return this.haltReason;
    }

    /** Clears a hard stop after the mismatch/missing condition has been addressed. */
    reset(): void {
        this.haltReason = null;
    }

    isExhausted(pool: string): boolean {
        return this.exhaustedPools.has(pool);
    }

    lastEffectiveOf(candidateId: string): string | null {
        return this.state(candidateId).lastEffective;
    }

    history(): RouterEvent[] {
        return [...this.events];
    }

    lastReason(): string | null {
        return this.lastChoice?.reason ?? null;
    }

    private computeChoice(
        role: string,
        candidates: Candidate[],
        now: number,
        remaining: (pool: string) => number | null,
        expert: boolean,
    ): RouterChoice {
        if (this.haltReason !== null) {
            return { reason: `halted:${this.haltReason}`, candidates: [] };
        }
        const ordered = [...candidates].sort(compareCandidates);
        const eligible = ordered.filter((c) => {
            const state = this.state(c.id);
            return !this.disabledPools.has(c.pool) && c.authorized && !state.authFailed && !state.missing && c.roles.includes(role);
        });
        const ids = eligible.map((c) => c.id);
        if (eligible.length === 0) {
            const roleMatched = ordered.some((c) => c.roles.includes(role));
            return {
                reason: roleMatched ? "no-authorized-candidate" : `no-candidate-for-role:${role}`,
                candidates: [],
            };
        }

        let exhaustedCount = 0;
        let reserveCount = 0;
        const exhaustedHits: string[] = [];

        for (const c of eligible) {
            const state = this.state(c.id);
            if (state.limitedUntil !== null && now < state.limitedUntil) {
                // No immediate fallback past a rate-limited candidate: delay instead.
                return { reason: `limited-cooldown:${c.id}`, candidates: ids };
            }
            const rem = remaining(c.pool);
            if (this.exhaustedPools.has(c.pool)) {
                if (rem === null || rem <= 0) {
                    exhaustedCount++;
                    if (!exhaustedHits.includes(c.pool)) exhaustedHits.push(c.pool);
                    continue;
                }
                // Positive remaining proves the pool was refreshed.
                this.exhaustedPools.delete(c.pool);
            }
            if (rem === null || !Number.isFinite(rem) || rem > 1) continue;
            if (rem <= 0) {
                this.exhaustedPools.add(c.pool);
                exhaustedCount++;
                if (!exhaustedHits.includes(c.pool)) exhaustedHits.push(c.pool);
                continue;
            }
            if (!expert && rem !== null && rem <= this.reserveFraction) {
                reserveCount++;
                continue;
            }
            return { selected: c, reason: "priority", candidates: ids };
        }

        let reason: string;
        if (exhaustedCount === eligible.length && reserveCount === 0) {
            reason = `all-exhausted:${exhaustedHits.join(",")}`;
        } else if (reserveCount === eligible.length && exhaustedCount === 0) {
            reason = "reserve-protected";
        } else {
            reason = "no-available-candidate";
        }
        return { reason, candidates: ids };
    }

    private state(candidateId: string): CandidateState {
        let state = this.states.get(candidateId);
        if (!state) {
            state = { authFailed: false, missing: false, limitedUntil: null, lastEffective: null };
            this.states.set(candidateId, state);
        }
        return state;
    }

    private push(event: RouterEvent): void {
        this.events.push(event);
        if (this.events.length > this.historyLimit) {
            this.events.splice(0, this.events.length - this.historyLimit);
        }
    }
}
