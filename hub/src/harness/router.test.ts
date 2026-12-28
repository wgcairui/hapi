import { describe, expect, test } from "bun:test";
import { type Candidate, Router } from "./router";

function cand(id: string, pool: string, roles: string[], authorized = true): Candidate {
    return { id, pool, roles, authorized };
}

const available = () => 1;

describe("deterministic priority order", () => {
    test("orders by pool then id regardless of input order", () => {
        const router = new Router();
        const candidates = [
            cand("b", "pool-b", ["code"]),
            cand("a", "pool-b", ["code"]),
            cand("z", "pool-a", ["code"]),
        ];
        const first = router.choose("code", candidates, 0, available, false);
        expect(first.selected?.id).toBe("z");
        expect(first.candidates).toEqual(["z", "a", "b"]);

        const second = router.choose("code", candidates, 1, available, false);
        expect(second.selected?.id).toBe("z");
        expect(second.candidates).toEqual(["z", "a", "b"]);
    });

    test("falls through priority order within a pool", () => {
        const router = new Router();
        const candidates = [
            cand("a", "p", ["code"]),
            cand("b", "p", ["code"]),
        ];
        const choice = router.choose("code", candidates, 0, available, false);
        expect(choice.selected?.id).toBe("a");
    });
});

describe("role and authorization filtering", () => {
    test("hard stop when no candidate carries the role", () => {
        const router = new Router();
        const choice = router.choose("review", [cand("a", "p", ["code"])], 0, available, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("no-candidate-for-role:review");
        expect(choice.candidates).toEqual([]);
    });

    test("filters unauthorized candidates", () => {
        const router = new Router();
        const candidates = [cand("bad", "p", ["code"], false), cand("good", "q", ["code"])];
        const choice = router.choose("code", candidates, 0, available, false);
        expect(choice.selected?.id).toBe("good");
        expect(choice.candidates).toEqual(["good"]);
    });

    test("reports no-authorized-candidate when only unauthorized remain", () => {
        const router = new Router();
        const choice = router.choose("code", [cand("a", "p", ["code"], false)], 0, available, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("no-authorized-candidate");
    });
});

describe("reserve 10% unless expert", () => {
    test("non-expert skips pools at or below the reserve", () => {
        const router = new Router();
        const choice = router.choose("code", [cand("a", "p", ["code"])], 0, () => 0.05, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("reserve-protected");
    });

    test("exactly at the reserve is still protected for non-expert", () => {
        const router = new Router();
        const choice = router.choose("code", [cand("a", "p", ["code"])], 0, () => 0.1, false);
        expect(choice.selected).toBeUndefined();
    });

    test("expert may consume the reserve", () => {
        const router = new Router();
        const choice = router.choose("code", [cand("a", "p", ["code"])], 0, () => 0.05, true);
        expect(choice.selected?.id).toBe("a");
    });

    test("unknown or malformed quota never grants dispatch", () => {
        for (const value of [null, NaN, Infinity, 2]) {
            expect(new Router().choose("code", [cand("a", "p", ["code"])], 0, () => value, true).selected).toBeUndefined()
        }
    })

    test("non-expert falls back to another pool instead of consuming reserve", () => {
        const router = new Router();
        const candidates = [cand("a", "low", ["code"]), cand("b", "ok", ["code"])];
        const remaining = (pool: string) => (pool === "low" ? 0.08 : 0.5);
        const choice = router.choose("code", candidates, 0, remaining, false);
        expect(choice.selected?.id).toBe("b");
        expect(choice.candidates).toEqual(["a", "b"]);
    });
});

describe("limited: cooldown with no immediate fallback", () => {
    test("limited candidate delays dispatch instead of falling back", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"]), cand("b", "p", ["code"])];
        router.report(candidates[0], "limited", 1000);
        const choice = router.choose("code", candidates, 1005, available, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("limited-cooldown:a");
        expect(choice.candidates).toEqual(["a", "b"]);
    });

    test("candidate becomes eligible again after the cooldown", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"])];
        router.report(candidates[0], "limited", 1000);
        const during = router.choose("code", candidates, 60_999, available, false);
        expect(during.selected).toBeUndefined();
        const after = router.choose("code", candidates, 61_000, available, false);
        expect(after.selected?.id).toBe("a");
    });

    test("cooldown duration is configurable", () => {
        const router = new Router({ limitedCooldownMs: 5000 });
        const candidates = [cand("a", "p", ["code"])];
        router.report(candidates[0], "limited", 100);
        expect(router.choose("code", candidates, 5099, available, false).selected).toBeUndefined();
        expect(router.choose("code", candidates, 5100, available, false).selected?.id).toBe("a");
    });

    test("a higher-priority available candidate is still selected normally", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"]), cand("b", "p", ["code"])];
        router.report(candidates[1], "limited", 0);
        const choice = router.choose("code", candidates, 1, available, false);
        expect(choice.selected?.id).toBe("a");
    });
});

describe("auth failures disable the candidate", () => {
    test("auth-disabled candidate is skipped, dispatch falls to next", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"]), cand("b", "q", ["code"])];
        router.report(candidates[0], "auth", 0);
        const choice = router.choose("code", candidates, 1, available, false);
        expect(choice.selected?.id).toBe("b");
        expect(choice.candidates).toEqual(["b"]);
    });

    test("disablement persists across calls", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"])];
        router.report(candidates[0], "auth", 0);
        const choice = router.choose("code", candidates, 1, available, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("no-authorized-candidate");
    });
});

describe("exhaustion until refresh", () => {
    test("exhausted pool switches to same-capability candidate", () => {
        const router = new Router();
        const candidates = [cand("a", "p1", ["code"]), cand("b", "p2", ["code"])];
        router.report(candidates[0], "exhausted", 0);
        const choice = router.choose("code", candidates, 1, pool => pool === "p1" ? null : 1, false);
        expect(choice.selected?.id).toBe("b");
        expect(choice.candidates).toEqual(["a", "b"]);
        expect(router.isExhausted("p1")).toBe(true);
    });

    test("exhausted pool stays unavailable while remaining is null or zero", () => {
        const router = new Router();
        const candidates = [cand("a", "p1", ["code"])];
        router.report(candidates[0], "exhausted", 0);
        expect(router.choose("code", candidates, 1, () => null, false).reason).toBe(
            "all-exhausted:p1",
        );
        expect(router.choose("code", candidates, 2, () => 0, false).selected).toBeUndefined();
    });

    test("pool is refreshed once remaining turns positive", () => {
        const router = new Router();
        const candidates = [cand("a", "p1", ["code"])];
        router.report(candidates[0], "exhausted", 0);
        let remaining = 0;
        const quota = () => remaining;
        expect(router.choose("code", candidates, 1, quota, false).selected).toBeUndefined();
        remaining = 0.4;
        const choice = router.choose("code", candidates, 2, quota, false);
        expect(choice.selected?.id).toBe("a");
        expect(router.isExhausted("p1")).toBe(false);
    });

    test("remaining <= 0 exhausts a pool without an explicit report", () => {
        const router = new Router();
        const candidates = [cand("a", "p1", ["code"]), cand("b", "p2", ["code"])];
        const choice = router.choose("code", candidates, 0, (pool) => (pool === "p1" ? 0 : 1), false);
        expect(choice.selected?.id).toBe("b");
        expect(router.isExhausted("p1")).toBe(true);
    });

    test("all pools exhausted reports a waiting state", () => {
        const router = new Router();
        const candidates = [cand("a", "p1", ["code"]), cand("b", "p2", ["code"])];
        router.report(candidates[0], "exhausted", 0);
        router.report(candidates[1], "exhausted", 0);
        const choice = router.choose("code", candidates, 1, () => null, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("all-exhausted:p1,p2");
    });
});

describe("missing and mismatch hard stops", () => {
    test("missing candidate halts dispatch until reset", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"]), cand("b", "q", ["code"])];
        router.report(candidates[0], "missing", 0);
        const choice = router.choose("code", candidates, 1, available, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("halted:missing:a");
        expect(choice.candidates).toEqual([]);
        expect(router.halted).toBe("missing:a");

        router.reset();
        const after = router.choose("code", candidates, 2, available, false);
        expect(after.selected?.id).toBe("b");
    });

    test("effective model deviating from the target halts dispatch", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"]), cand("b", "q", ["code"])];
        router.report(candidates[0], "success", 10, "other-model");
        const choice = router.choose("code", candidates, 11, available, false);
        expect(choice.selected).toBeUndefined();
        expect(choice.reason).toBe("halted:mismatch:a->other-model");
        expect(router.halted).toBe("mismatch:a->other-model");
    });

    test("successful report with matching effective model keeps dispatching", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"])];
        router.report(candidates[0], "success", 0, "a");
        const choice = router.choose("code", candidates, 1, available, false);
        expect(choice.selected?.id).toBe("a");
        expect(router.lastEffectiveOf("a")).toBe("a");
    });

    test("success clears a limited cooldown and records the effective model", () => {
        const router = new Router({ limitedCooldownMs: 60_000 });
        const candidates = [cand("a", "p", ["code"])];
        router.report(candidates[0], "limited", 0);
        router.report(candidates[0], "success", 10, "a");
        const choice = router.choose("code", candidates, 11, available, false);
        expect(choice.selected?.id).toBe("a");
        expect(router.lastEffectiveOf("a")).toBe("a");
    });

    test("success refreshes an exhausted pool", () => {
        const router = new Router();
        const candidates = [cand("a", "p", ["code"])];
        router.report(candidates[0], "exhausted", 0);
        expect(router.isExhausted("p")).toBe(true);
        router.report(candidates[0], "success", 1, "a");
        expect(router.isExhausted("p")).toBe(false);
    });

    test("first halt reason is kept when multiple hard stops occur", () => {
        const router = new Router();
        const a = cand("a", "p", ["code"]);
        const b = cand("b", "q", ["code"]);
        router.report(a, "missing", 0);
        router.report(b, "success", 1, "wrong");
        expect(router.halted).toBe("missing:a");
    });
});

describe("record keeping", () => {
    test("history records choices and reports with reasons and effective model", () => {
        const router = new Router();
        const a = cand("a", "p", ["code"]);
        router.choose("code", [a], 1, available, false);
        router.report(a, "success", 2, "a");
        const events = router.history();
        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({
            at: 1,
            kind: "choose",
            role: "code",
            reason: "priority",
            candidateId: "a",
        });
        expect(events[1]).toMatchObject({
            at: 2,
            kind: "report",
            candidateId: "a",
            reason: "success",
            effective: "a",
        });
        expect(router.lastReason()).toBe("priority");
    });

    test("history is capped at the configured limit", () => {
        const router = new Router({ historyLimit: 2 });
        const a = cand("a", "p", ["code"]);
        router.report(a, "limited", 0);
        router.report(a, "success", 1, "a");
        router.choose("code", [a], 2, available, false);
        const events = router.history();
        expect(events).toHaveLength(2);
        expect(events[0].at).toBe(1);
        expect(events[1].at).toBe(2);
    });
});

test('authentication failure disables every model sharing the credential', () => {
    const router = new Router()
    router.report(cand('one','same',['inspect']), 'auth', 0)
    expect(router.choose('plan', [cand('two','same',['plan'])], 1, available, true).selected).toBeUndefined()
})
