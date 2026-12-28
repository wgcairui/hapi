export type WindowSample = {
    pool: string;
    window: string;
    usedPercent: number;
    resetsAt: number;
    sampledAt: number;
};

interface PoolState {
    windows: Map<string, WindowSample>;
    inFlight: number;
}

function isValidSample(s: unknown): s is WindowSample {
    if (typeof s !== "object" || s === null) return false;
    const v = s as Record<string, unknown>;
    return (
        typeof v.pool === "string" &&
        v.pool.length > 0 &&
        typeof v.window === "string" &&
        v.window.length > 0 &&
        typeof v.usedPercent === "number" &&
        Number.isFinite(v.usedPercent) &&
        v.usedPercent >= 0 &&
        v.usedPercent <= 100 &&
        typeof v.resetsAt === "number" &&
        Number.isFinite(v.resetsAt) &&
        v.resetsAt > 0 &&
        typeof v.sampledAt === "number" &&
        Number.isFinite(v.sampledAt) &&
        v.sampledAt > 0
    );
}

/**
 * Tracks provider quota windows per pool with percentage granularity.
 * Each lease costs 1 percentage point. Enforces:
 * - a global concurrent lease cap (`parallel`),
 * - an expert-only reserve (`reserve` points withheld from normal leases).
 * Missing, invalid, stale or reset windows yield no budget (`null`) until a
 * fresh sample arrives.
 */
export class Budget {
    private ttlMs: number;
    private reserve: number;
    private parallel: number;
    private pools: Map<string, PoolState> = new Map();
    private totalInFlight = 0;

    constructor(ttlMs = 60000, reserve = 10, parallel = 2) {
        this.ttlMs = ttlMs;
        this.reserve = reserve;
        this.parallel = parallel;
    }

    /**
     * Merge new samples. Only newer samples (by `sampledAt`) overwrite stored
     * ones, so a lagging/stale response cannot roll back fresher data.
     * Samples with an equal timestamp for the same pool/window are accepted
     * only when their used percent is higher, so a low-usage sample cannot
     * reopen dispatch that a higher-usage sample already closed.
     * Invalid entries are ignored. In-flight reservations are untouched.
     */
    update(samples: WindowSample[]): void {
        if (!Array.isArray(samples)) return;
        for (const raw of samples) {
            if (!isValidSample(raw)) continue;
            const state = this.pools.get(raw.pool) ?? { windows: new Map<string, WindowSample>(), inFlight: 0 }
            const previous = state.windows.get(raw.window)
            if (previous && raw.sampledAt < previous.sampledAt) continue
            if (
                previous &&
                raw.sampledAt === previous.sampledAt &&
                raw.usedPercent <= previous.usedPercent
            ) {
                continue
            }
            state.windows.set(raw.window, { ...raw })
            this.pools.set(raw.pool, state)
        }
    }

    /** Percentage points still available, or `null` when unknown/unusable. */
    remaining(pool: string, now: number): number | null {
        if (!Number.isFinite(this.ttlMs)) return null;
        const state = this.pools.get(pool);
        if (!state) return null;
        let available = 100
        for (const sample of state.windows.values()) {
            const age = now - sample.sampledAt
            if (!Number.isFinite(age) || age < 0 || age > this.ttlMs || now >= sample.resetsAt) return null
            available = Math.min(available, 100 - sample.usedPercent)
        }
        return Math.max(0, Math.floor(available - state.inFlight))
    }

    /**
     * Try to take one percentage point from `pool`. Returns a release
     * function (idempotent) or `null` when no budget / no concurrency slot.
     * Normal (non-expert) leases cannot dip into the expert reserve.
     */
    acquire(pool: string, expert: boolean, now: number): (() => void) | null {
        const state = this.pools.get(pool);
        if (!state) return null;
        const available = this.remaining(pool, now)
        if (available === null || available < (expert ? 1 : 1 + this.reserve)) return null
        if (this.totalInFlight >= this.parallel) return null

        state.inFlight += 1;
        this.totalInFlight += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            state.inFlight -= 1;
            this.totalInFlight -= 1;
        };
    }
}

/**
 * Refresh the budget from a loader. Runs the loader only when automatic
 * refresh is enabled or a manual refresh was explicitly requested; passive
 * paths must not trigger the Runner. Failures leave the previous state intact.
 */
export async function refreshBudget(
    b: Budget,
    load: () => Promise<WindowSample[]>,
    automatic: boolean,
    manual: boolean,
): Promise<void> {
    if (!automatic && !manual) return;
    let samples: WindowSample[];
    try {
        samples = await load();
    } catch {
        return;
    }
    b.update(samples);
}
