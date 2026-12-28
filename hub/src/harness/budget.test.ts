import { describe, expect, test } from "bun:test";
import { Budget, refreshBudget, type WindowSample } from "./budget";

function sample(overrides: Partial<WindowSample> = {}): WindowSample {
    return {
        pool: "free",
        window: "w1",
        usedPercent: 0,
        resetsAt: 100000,
        sampledAt: 1000,
        ...overrides,
    };
}

describe("Budget.update / remaining", () => {
    test("unknown pool returns null", () => {
        const b = new Budget();
        expect(b.remaining("free", 2000)).toBeNull();
        expect(b.acquire("free", false, 2000)).toBeNull();
    });

    test("invalid samples are ignored", () => {
        const b = new Budget();
        const bad: unknown[] = [
            null,
            {},
            { pool: "", window: "w", usedPercent: 0, resetsAt: 1, sampledAt: 1 },
            { pool: "free", window: "", usedPercent: 0, resetsAt: 1, sampledAt: 1 },
            { pool: "free", window: "w", usedPercent: 120, resetsAt: 1, sampledAt: 1 },
            { pool: "free", window: "w", usedPercent: -5, resetsAt: 1, sampledAt: 1 },
            { pool: "free", window: "w", usedPercent: Number.NaN, resetsAt: 1, sampledAt: 1 },
            { pool: "free", window: "w", usedPercent: 0, resetsAt: 0, sampledAt: 1 },
            { pool: "free", window: "w", usedPercent: 0, resetsAt: 1, sampledAt: -1 },
        ];
        b.update(bad as WindowSample[]);
        expect(b.remaining("free", 2000)).toBeNull();
    });

    test("stale sample (past TTL) is rejected until new sample", () => {
        const b = new Budget(60000);
        b.update([sample({ sampledAt: 1000 })]);
        // TTL boundary is exclusive: exactly ttlMs old is still usable.
        expect(b.remaining("free", 61000)).toBe(100);
        expect(b.remaining("free", 61001)).toBeNull();
        expect(b.acquire("free", true, 61001)).toBeNull();
        b.update([sample({ sampledAt: 61001 })]);
        expect(b.remaining("free", 61001)).toBe(100);
    });

    test("reset window (resetsAt passed) is rejected until new sample", () => {
        const b = new Budget(600000);
        b.update([sample({ resetsAt: 5000 })]);
        expect(b.remaining("free", 4999)).toBe(100);
        expect(b.remaining("free", 5000)).toBeNull();
        expect(b.acquire("free", true, 5000)).toBeNull();
        // New sample with a fresh window restores the pool.
        b.update([sample({ window: "w1", resetsAt: 999999, sampledAt: 5000 })]);
        expect(b.remaining("free", 5000)).toBe(100);
    });

    test("reset only affects the corresponding pool", () => {
        const b = new Budget(600000);
        b.update([
            sample({ pool: "free", resetsAt: 5000 }),
            sample({ pool: "paid", resetsAt: 999999 }),
        ]);
        expect(b.remaining("free", 5000)).toBeNull();
        expect(b.remaining("paid", 5000)).toBe(100);
    });

    test("stale sample does not overwrite a fresher one", () => {
        const b = new Budget(600000);
        b.update([sample({ usedPercent: 50, sampledAt: 5000 })]);
        b.update([sample({ usedPercent: 90, sampledAt: 4000 })]);
        expect(b.remaining("free", 5000)).toBe(50);
    });

    test("newer sample overwrites and replaces window", () => {
        const b = new Budget(600000);
        b.update([sample({ usedPercent: 50, sampledAt: 1000 })]);
        b.update([sample({ window: "w2", usedPercent: 80, sampledAt: 2000 })]);
        expect(b.remaining("free", 2000)).toBe(20);
    });
});

describe("Budget.acquire", () => {
    test("leases cost 1 percentage point and release restores", () => {
        const b = new Budget(600000);
        b.update([sample({ usedPercent: 98, sampledAt: 1000 })]);
        expect(b.remaining("free", 1500)).toBe(2);
        const r1 = b.acquire("free", true, 1500);
        expect(r1).not.toBeNull();
        expect(b.remaining("free", 1500)).toBe(1);
        const r2 = b.acquire("free", true, 1500);
        expect(r2).not.toBeNull();
        expect(b.remaining("free", 1500)).toBe(0);
        expect(b.acquire("free", true, 1500)).toBeNull();
        r1!();
        expect(b.remaining("free", 1500)).toBe(1);
        r2!();
    });

    test("release is idempotent", () => {
        const b = new Budget(600000, 0, 5);
        b.update([sample({ sampledAt: 1000 })]);
        const r = b.acquire("free", true, 1500)!;
        r();
        r();
        expect(b.remaining("free", 1500)).toBe(100);
    });

    test("normal tasks cannot exhaust the expert reserve", () => {
        const b = new Budget(600000, 10, 100);
        b.update([sample({ usedPercent: 90, sampledAt: 1000 })]);
        // 10 points left, all reserved for experts.
        expect(b.acquire("free", false, 1500)).toBeNull();
        expect(b.acquire("free", true, 1500)).not.toBeNull();
    });

    test("normal can use capacity above the reserve", () => {
        const b = new Budget(600000, 10, 100);
        b.update([sample({ usedPercent: 85, sampledAt: 1000 })]);
        // 15 points left, 10 reserved -> 5 usable by normal tasks.
        expect(b.acquire("free", false, 1500)).not.toBeNull();
        expect(b.acquire("free", false, 1500)).not.toBeNull();
        expect(b.acquire("free", false, 1500)).not.toBeNull();
        expect(b.acquire("free", false, 1500)).not.toBeNull();
        expect(b.acquire("free", false, 1500)).not.toBeNull();
        expect(b.acquire("free", false, 1500)).toBeNull();
        // Experts still have the reserve available.
        expect(b.acquire("free", true, 1500)).not.toBeNull();
    });

    test("global concurrent cap applies across pools", () => {
        const b = new Budget(600000, 0, 2);
        b.update([
            sample({ pool: "a", sampledAt: 1000 }),
            sample({ pool: "b", sampledAt: 1000 }),
        ]);
        expect(b.acquire("a", true, 1500)).not.toBeNull();
        expect(b.acquire("b", true, 1500)).not.toBeNull();
        expect(b.acquire("a", true, 1500)).toBeNull();
        expect(b.acquire("b", true, 1500)).toBeNull();
    });

    test("acquire on stale/reset window is rejected", () => {
        const b = new Budget(60000, 0);
        b.update([sample({ sampledAt: 1000, resetsAt: 999999 })]);
        expect(b.acquire("free", true, 200000)).toBeNull();
    });
});

describe("refreshBudget", () => {
    test("no automatic and no manual: loader is not invoked", async () => {
        const b = new Budget();
        let called = 0;
        await refreshBudget(b, async () => {
            called += 1;
            return [sample()];
        }, false, false);
        expect(called).toBe(0);
        expect(b.remaining("free", 2000)).toBeNull();
    });

    test("automatic refresh triggers the loader", async () => {
        const b = new Budget();
        let called = 0;
        await refreshBudget(b, async () => {
            called += 1;
            return [sample()];
        }, true, false);
        expect(called).toBe(1);
        expect(b.remaining("free", 2000)).toBe(100);
    });

    test("manual refresh works even with automatic disabled", async () => {
        const b = new Budget();
        let called = 0;
        await refreshBudget(b, async () => {
            called += 1;
            return [sample({ usedPercent: 30 })];
        }, false, true);
        expect(called).toBe(1);
        expect(b.remaining("free", 2000)).toBe(70);
    });

    test("loader failure keeps previous state", async () => {
        const b = new Budget();
        b.update([sample({ usedPercent: 40 })]);
        await refreshBudget(b, async () => {
            throw new Error("runner down");
        }, true, false);
        expect(b.remaining("free", 2000)).toBe(60);
    });

    test("refresh does not clear in-flight reservations", async () => {
        const b = new Budget(600000, 0, 10);
        b.update([sample({ usedPercent: 0, sampledAt: 1000 })]);
        const release = b.acquire("free", true, 1500)!;
        await refreshBudget(b, async () => [sample({ usedPercent: 0, sampledAt: 2000 })], true, false);
        // 1 point still leased: 99 remain, not 100.
        expect(b.remaining("free", 2500)).toBe(99);
        release();
        expect(b.remaining("free", 2500)).toBe(100);
    });

    test("refresh cannot bypass the concurrent cap via re-sample", async () => {
        const b = new Budget(600000, 0, 1);
        b.update([sample({ sampledAt: 1000 })]);
        expect(b.acquire("free", true, 1500)).not.toBeNull();
        await refreshBudget(b, async () => [sample({ sampledAt: 2000 })], true, false);
        expect(b.acquire("free", true, 2500)).toBeNull();
    });
});

test('a short window reset never restores the weekly allowance', () => {
    const b = new Budget()
    b.update([sample({window:'weekly', usedPercent:99}), sample({resetsAt:2000})])
    expect(b.remaining('free',1500)).toBe(1)
    expect(b.remaining('free',2000)).toBeNull()
    b.update([sample({sampledAt:2100})])
    expect(b.remaining('free',2100)).toBe(1)
    expect(b.acquire('free',false,2100)).toBeNull()
})

test('PHONE-12: equal timestamps keep the higher usedPercent for the same pool/window', () => {
    const b = new Budget(600000)
    b.update([sample({ usedPercent: 90, sampledAt: 5000 })])
    expect(b.remaining('free', 5000)).toBe(10)
    // Same sampledAt, lower usage arrives later: must NOT reopen dispatch.
    b.update([sample({ usedPercent: 10, sampledAt: 5000 })])
    expect(b.remaining('free', 5000)).toBe(10)
    expect(b.acquire('free', false, 5000)).toBeNull()
    // Equal timestamp with higher usage still updates.
    b.update([sample({ usedPercent: 95, sampledAt: 5000 })])
    expect(b.remaining('free', 5000)).toBe(5)
    // A genuinely newer sample can restore/refresh quota.
    b.update([sample({ usedPercent: 40, sampledAt: 6000 })])
    expect(b.remaining('free', 6000)).toBe(60)
    expect(b.acquire('free', false, 6000)).not.toBeNull()
})

test('SIM-TTL2: non-finite ttlMs must disable samples entirely', () => {
    const ttls = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
    for (const ttl of ttls) {
        const b = new Budget(ttl, 0, 5)
        // Valid sample, normal now: a non-finite TTL must not let anything pass.
        b.update([sample({ usedPercent: 0, sampledAt: 1000, resetsAt: 999999 })])
        expect(b.remaining('free', 1500)).toBeNull()
        expect(b.acquire('free', false, 1500)).toBeNull()
        expect(b.acquire('free', true, 1500)).toBeNull()
    }
})

test('SIM-TTL2: ttl exact boundary (age === ttlMs is valid, age > ttlMs expires)', () => {
    const ttlMs = 100
    const b = new Budget(ttlMs, 0, 5)
    b.update([sample({ usedPercent: 0, sampledAt: 1000, resetsAt: 999999 })])
    // Fresh sample.
    expect(b.remaining('free', 1000)).toBe(100)
    // Exactly at the TTL boundary: age === ttlMs is still valid.
    expect(b.remaining('free', 1000 + ttlMs)).toBe(100)
    expect(b.acquire('free', false, 1000 + ttlMs)).not.toBeNull()
    // One tick past the boundary: age > ttlMs expires.
    expect(b.remaining('free', 1000 + ttlMs + 1)).toBeNull()
    expect(b.acquire('free', false, 1000 + ttlMs + 1)).toBeNull()
})

test('SIM-TTL2: non-finite sample age must invalidate, including Infinity', () => {
    const b = new Budget(600000, 0, 5)
    b.update([sample({ usedPercent: 0, sampledAt: 1000, resetsAt: 999999 })])
    expect(b.remaining('free', 1500)).toBe(100)
    // Positive-Infinity age is never usable.
    expect(b.remaining('free', Number.POSITIVE_INFINITY)).toBeNull()
    expect(b.acquire('free', false, Number.POSITIVE_INFINITY)).toBeNull()
    // Negative-Infinity age (now before sampledAt) is never usable.
    expect(b.remaining('free', Number.NEGATIVE_INFINITY)).toBeNull()
    expect(b.acquire('free', false, Number.NEGATIVE_INFINITY)).toBeNull()
    // NaN now is rejected too.
    expect(b.remaining('free', Number.NaN)).toBeNull()
    expect(b.acquire('free', false, Number.NaN)).toBeNull()
})
