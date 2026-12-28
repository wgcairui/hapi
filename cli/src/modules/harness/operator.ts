/**
 * File-based operator approval for headless (LaunchAgent) runs.
 *
 * A JSON challenge carrying a task UUID is published atomically as
 * `<uuid>.request` inside a fixed private directory. A human operator, working
 * from a local terminal, reviews it and writes a separate `<uuid>.answer` file
 * embedding the same task UUID. The agent never writes the answer itself
 * (no self-approval) and never logs challenge or answer contents.
 */

import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLL_MS = 250;
const DEFAULT_DIR = join(homedir(), ".hapi-personal", "approvals");

function isUuid(value: unknown): value is string {
    return typeof value === "string" && UUID_RE.test(value);
}

function parseChallenge(challenge: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(challenge);
    } catch {
        throw new Error("challenge is not valid JSON");
    }
    if (parsed === null || typeof parsed !== "object") {
        throw new Error("challenge must be a JSON object");
    }
    const task = (parsed as Record<string, unknown>).task;
    if (!isUuid(task)) {
        throw new Error("challenge task must be a valid UUID");
    }
    return task;
}

function currentUid(): number | undefined {
    const p = process as NodeJS.Process & { getuid?: () => number };
    return typeof p.getuid === "function" ? p.getuid() : undefined;
}

/**
 * The approval directory must be a real directory, not a symlink, owned by the
 * current user, with no access for group/others. Created if missing.
 */
function assertPrivateDir(dir: string): void {
    let st: import("node:fs").Stats;
    try {
        st = lstatSync(dir);
    } catch {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        st = lstatSync(dir);
    }
    if (st.isSymbolicLink()) throw new Error("approval directory must not be a symlink");
    if (!st.isDirectory()) throw new Error("approval path is not a directory");
    if ((st.mode & 0o077) !== 0) throw new Error("approval directory must be private (mode 0700)");
    const uid = currentUid();
    if (uid !== undefined && st.uid !== uid) {
        throw new Error("approval directory must be owned by the current user");
    }
}

function removeQuiet(path: string): void {
    try {
        rmSync(path, { force: true });
    } catch {
        // best-effort cleanup; never surface file details
    }
}

/** Atomic publish: write a private temp file in the same dir, then rename. */
function publishAtomic(path: string, content: string): void {
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    let fd: number | undefined;
    try {
        fd = openSync(tmp, "wx", 0o600);
        writeFileSync(fd, content);
        closeSync(fd);
        fd = undefined;
        renameSync(tmp, path);
    } finally {
        if (fd !== undefined) closeSync(fd);
        removeQuiet(tmp);
    }
}

function exists(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch {
        return false;
    }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read a fresh, matching answer, or null to keep waiting.
 * - A pre-existing (stale) answer older than the publish moment is ignored.
 * - A symlink answer aborts instead of being followed.
 * - An answer naming a different task UUID is refused.
 * - Partial/invalid JSON is ignored until the operator finishes writing.
 */
function tryReadAnswer(answerPath: string, publishedAt: number, task: string): string | null {
    let st: import("node:fs").Stats;
    try {
        st = lstatSync(answerPath);
    } catch {
        return null;
    }
    if (st.isSymbolicLink()) throw new Error("answer file must not be a symlink");
    if (!st.isFile() || st.uid !== currentUid() || (st.mode & 0o077) || st.size > 4096) {
        throw new Error("unsafe operator answer")
    }
    if (st.mtimeMs < publishedAt) return null; // stale answer from an earlier request
    let raw: string;
    try {
        raw = readFileSync(answerPath, "utf8");
    } catch {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (parsed === null || typeof parsed !== "object") return null;
    const answerTask = (parsed as Record<string, unknown>).task;
    if (answerTask !== task) {
        throw new Error("answer does not match the requested task");
    }
    if ((parsed as Record<string, unknown>).decision !== "approved") throw new Error("operator denied")
    return raw;
}

/**
 * Publish the challenge and wait for the operator's reviewed answer.
 * Resolves with the answer file content; rejects on timeout or cancellation
 * (request file removed externally). Both files are cleaned up on success,
 * timeout and cancellation. Polls every 250ms. Never writes an answer.
 */
export async function requestOperator(
    challenge: string,
    dir: string = DEFAULT_DIR,
    timeoutMs: number = 55_000,
): Promise<string> {
    const task = parseChallenge(challenge);
    const channel = process.env.HAPI_PHONE_CHANNEL
    if (channel && dir === DEFAULT_DIR) {
        if (!isUuid(channel)) throw new Error('Invalid phone channel')
        assertPrivateDir(dir)
        dir = join(dir, channel)
        timeoutMs = 310_000
    }
    assertPrivateDir(dir);
    const requestPath = join(dir, `${task}.request`);
    const answerPath = join(dir, `${task}.answer`);
    removeQuiet(requestPath);
    removeQuiet(answerPath);
    const publishedAt = Date.now();
    publishAtomic(requestPath, challenge);
    try {
        const deadline = publishedAt + timeoutMs;
        for (;;) {
            await sleep(POLL_MS);
            if (!exists(requestPath)) {
                throw new Error("operator request was cancelled");
            }
            const answer = tryReadAnswer(answerPath, publishedAt, task);
            if (answer !== null) return answer;
            if (Date.now() >= deadline) {
                throw new Error("operator approval timed out");
            }
        }
    } finally {
        removeQuiet(requestPath);
        removeQuiet(answerPath);
    }
}
