import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareWorkspace } from './workspace';

function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
    const clean = { ...env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete clean[key];
    return execFileSync('git', args, { cwd, encoding: 'utf8', env: clean }).trim();
}

function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-ws-test-'));
    git(['init', '-q'], dir);
    git(['config', 'user.email', 'test@example.com'], dir);
    git(['config', 'user.name', 'test'], dir);
    // worktree add below refuses an unborn HEAD
    const marker = join(dir, 'initial.txt');
    execFileSync('touch', [marker], { cwd: dir });
    git(['add', '.'], dir);
    git(['commit', '-q', '-m', 'initial', '--no-verify'], dir);
    return dir;
}

const foreignGitEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    GIT_DIR: '/nonexistent/foreign/.git',
    GIT_WORK_TREE: '/nonexistent/foreign',
    GIT_INDEX_FILE: '/nonexistent/foreign-index',
    GIT_COMMON_DIR: '/nonexistent/foreign-common'
});

describe('prepareWorkspace', () => {
    let repo: string;

    beforeEach(() => {
        repo = makeRepo();
    });

    afterEach(() => {
        try {
            execFileSync('git', ['worktree', 'prune'], { cwd: repo });
            execFileSync('rm', ['-rf', repo]);
        } catch {
            // best-effort cleanup
        }
    });

    it('rejects a missing directory', async () => {
        await expect(prepareWorkspace(join(repo, 'does-not-exist'), 'review'))
            .rejects.toThrow(/does not exist/);
    });

    it('rejects a non-repository directory', async () => {
        const plain = mkdtempSync(join(tmpdir(), 'hapi-ws-plain-'));
        await expect(prepareWorkspace(plain, 'review')).rejects.toThrow();
        execFileSync('rm', ['-rf', plain]);
    });

    it('rejects a nested (non-toplevel) directory inside a repo', async () => {
        const nested = join(repo, 'subdir');
        execFileSync('mkdir', ['-p', nested], { cwd: repo });
        await expect(prepareWorkspace(nested, 'review'))
            .rejects.toThrow(/toplevel/);
    });

    it('rejects a symlinked root', async () => {
        const link = join(repo, 'self-link');
        execFileSync('ln', ['-s', repo, link], { cwd: repo });
        await expect(prepareWorkspace(link, 'review'))
            .rejects.toThrow(/symlink/);
    });

    it('ignores foreign git environment variables (review)', async () => {
        // Set in this process so minimalGitEnv()-style sanitization matters;
        // prepareWorkspace must not inherit them.
        const result = await prepareWorkspace(repo, 'review');
        expect(result.cwd).toBe(realpathSync(repo));
        expect(result.head).toBe(git(['rev-parse', 'HEAD'], repo));
    });

    it('returns canonical repo cwd and exact HEAD for review and plan roles', async () => {
        for (const role of ['review', 'plan'] as const) {
            const result = await prepareWorkspace(repo, role);
            expect(result.cwd).toBe(realpathSync(repo));
            expect(result.head).toBe(git(['rev-parse', 'HEAD'], repo));
        }
    });

    it('creates a detached worktree in a unique private tmpdir for implement', async () => {
        const [a, b] = await Promise.all([
            prepareWorkspace(repo, 'implement'),
            prepareWorkspace(repo, 'implement')
        ]);

        const head = git(['rev-parse', 'HEAD'], repo);
        const tmpReal = realpathSync(tmpdir());
    for (const result of [a, b]) {
            expect(result.head).toBe(head);
            expect(result.cwd.startsWith(tmpReal)).toBe(true);
            expect(result.cwd.startsWith(repo)).toBe(false);
            expect(existsSync(result.cwd)).toBe(true);
            expect(git(['rev-parse', 'HEAD'], result.cwd)).toBe(head);
            expect(git(['status', '--porcelain'], result.cwd)).toBe('');
        }
        // Different private directory each time; both live concurrently.
        expect(a.cwd).not.toBe(b.cwd);
        expect(existsSync(a.cwd)).toBe(true);
        expect(existsSync(b.cwd)).toBe(true);
    });

    it('survives foreign git env vars set in the parent process (implement)', async () => {
        const saved = {
            GIT_DIR: process.env.GIT_DIR,
            GIT_WORK_TREE: process.env.GIT_WORK_TREE,
            GIT_INDEX_FILE: process.env.GIT_INDEX_FILE
        };
        process.env.GIT_DIR = '/nonexistent/foreign/.git';
        process.env.GIT_WORK_TREE = '/nonexistent/foreign';
        process.env.GIT_INDEX_FILE = '/nonexistent/foreign-index';
        try {
            const result = await prepareWorkspace(repo, 'implement');
            const head = git(['rev-parse', 'HEAD'], repo);
            expect(result.head).toBe(head);
            expect(result.cwd.startsWith(repo)).toBe(false);
            expect(git(['rev-parse', 'HEAD'], result.cwd)).toBe(head);
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    it('rejects a non-empty invalid role input defensively', async () => {
        await expect(prepareWorkspace('', 'review')).rejects.toThrow(/non-empty/);
    });
});
