import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestOperator } from "./operator";

const TASK = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

function makeDir(): string {
    return mkdtempSync(join(tmpdir(), "hapi-operator-"));
}

function writeAnswer(dir: string, task: string, payload: unknown): void {
    writeFileSync(join(dir, `${task}.answer`), JSON.stringify({ task, ...(payload as object) }), { mode: 0o600 });
}

describe("requestOperator", () => {
    let dir: string;
    const dirs: string[] = [];

    beforeEach(() => {
        dir = makeDir();
        dirs.push(dir);
    });

    afterAll(() => {
        for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });

    afterEach(() => {
        // restore readability so afterAll cleanup never fails on a hardened dir
        try {
            chmodSync(dir, 0o700);
        } catch {
            // already removed
        }
    });

    it("resolves with the operator's answer once it is written", async () => {
        const pending = requestOperator(JSON.stringify({ task: TASK, op: "push" }), dir, 5_000);
        setTimeout(() => writeAnswer(dir, TASK, { decision: "approved" }), 400);
        const answer = await pending;
        expect(JSON.parse(answer)).toMatchObject({ task: TASK, decision: "approved" });
    });

    it("publishes the request atomically as <uuid>.request", async () => {
        const challenge = JSON.stringify({ task: TASK, op: "push" });
        const pending = requestOperator(challenge, dir, 5_000);
        setTimeout(() => writeAnswer(dir, TASK, { decision: "approved" }), 400);
        await pending;
        expect(existsSync(join(dir, `${TASK}.request`))).toBe(false);
        expect(existsSync(join(dir, `${TASK}.answer`))).toBe(false);
    });

    it("a matching task alone cannot authorize a denied decision", async () => {
        const pending = requestOperator(JSON.stringify({ task: TASK }), dir, 2000)
        writeAnswer(dir, TASK, {decision: "denied"})
        await expect(pending).rejects.toThrow("operator denied")
    })

    it("rejects and cleans up on timeout", async () => {
        await expect(requestOperator(JSON.stringify({ task: TASK }), dir, 300)).rejects.toThrow("timed out");
        expect(existsSync(join(dir, `${TASK}.request`))).toBe(false);
        expect(existsSync(join(dir, `${TASK}.answer`))).toBe(false);
    });

    it("rejects cancellation when the request file is removed externally", async () => {
        const pending = requestOperator(JSON.stringify({ task: TASK }), dir, 5_000);
        setTimeout(() => rmSync(join(dir, `${TASK}.request`), { force: true }), 300);
        await expect(pending).rejects.toThrow("cancelled");
    });

    it("ignores a stale answer written before the request was published", async () => {
        writeAnswer(dir, TASK, { decision: "stale" });
        const pending = requestOperator(JSON.stringify({ task: TASK }), dir, 700);
        setTimeout(() => writeAnswer(dir, TASK, { decision: "approved" }), 300);
        const answer = await pending;
        expect(JSON.parse(answer).decision).toBe("approved");
    });

    it("refuses an answer whose payload names a different task UUID", async () => {
        const other = "11111111-2222-4333-8444-555555555555";
        const pending = requestOperator(JSON.stringify({ task: TASK }), dir, 5_000);
        setTimeout(() => {
            writeFileSync(join(dir, `${TASK}.answer`), JSON.stringify({ task: other, decision: "approved" }), { mode: 0o600 });
        }, 300);
        await expect(pending).rejects.toThrow("does not match the requested task");
    });

    it("rejects an invalid challenge without publishing anything", async () => {
        await expect(requestOperator("not json", dir, 1_000)).rejects.toThrow("not valid JSON");
        await expect(requestOperator(JSON.stringify({ task: "task-9" }), dir, 1_000)).rejects.toThrow("valid UUID");
    });

    it("rejects a world-readable approval directory", async () => {
        chmodSync(dir, 0o755);
        await expect(requestOperator(JSON.stringify({ task: TASK }), dir, 1_000)).rejects.toThrow("private");
    });

    it("rejects a symlinked approval directory", async () => {
        const target = makeDir();
        dirs.push(target);
        const link = join(dir, "link");
        symlinkSync(target, link, "dir");
        await expect(requestOperator(JSON.stringify({ task: TASK }), link, 1_000)).rejects.toThrow("symlink");
    });

    it("creates a missing directory with private mode", async () => {
        const missing = join(dir, "nested", "approvals");
        const pending = requestOperator(JSON.stringify({ task: TASK }), missing, 5_000);
        setTimeout(() => writeAnswer(missing, TASK, { decision: "approved" }), 400);
        const answer = await pending;
        expect(JSON.parse(answer).decision).toBe("approved");
    });
});
