import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { minimalGitEnv } from '@/utils/worktreeEnv';

const execFileP = promisify(execFile);

export type WorkspaceRole = 'implement' | 'review' | 'plan';

export interface PreparedWorkspace {
    cwd: string;
    head: string;
}

/** Run git with a trusted minimal env, no shell, hooks disabled. */
async function git(args: string[], cwd: string): Promise<string> {
    const { stdout } = await execFileP(
        'git',
        ['-c', 'core.hooksPath=/dev/null', ...args],
        { cwd, env: minimalGitEnv(), maxBuffer: 1024 * 1024 }
    );
    return stdout.trim();
}

/**
 * Validate that `root` is an existing, non-symlink, absolute path to a
 * git repository toplevel (not a nested directory, not a non-repo),
 * and return its canonical (realpath'd) path plus current HEAD commit.
 */
async function resolveRepoRoot(root: string): Promise<string> {
    if (typeof root !== 'string' || root.length === 0) {
        throw new Error('workspace root must be a non-empty path');
    }

    if (!isAbsolute(root)) throw new Error('workspace must be absolute');
    let stats;
    try {
        stats = lstatSync(root);
    } catch (error) {
        throw new Error(`workspace root does not exist: ${root}`, { cause: error });
    }
    if (stats.isSymbolicLink()) {
        throw new Error(`workspace root must not be a symlink: ${root}`);
    }
    if (!stats.isDirectory()) {
        throw new Error(`workspace root must be a directory: ${root}`);
    }

    const canonical = realpathSync(root);
    const toplevel = await git(['rev-parse', '--show-toplevel'], canonical);
    if (toplevel !== canonical) {
        throw new Error(`workspace root must be a repository toplevel: ${root} (toplevel: ${toplevel})`);
    }
    return canonical;
}

async function resolveHead(cwd: string): Promise<string> {
    return git(['rev-parse', 'HEAD'], cwd);
}

/**
 * Prepare a workspace for a role. `implement` roles get a fresh,
 * detached private worktree under a unique directory in os.tmpdir()
 * (outside the original repo, never cleaned up on success); `review`
 * and `plan` roles work directly in the existing canonical repo.
 */
export async function prepareWorkspace(root: string, role: WorkspaceRole, expectedHead?: string): Promise<PreparedWorkspace> {
    const canonical = await resolveRepoRoot(root);

    if (role !== 'implement') {
        return { cwd: canonical, head: await resolveHead(canonical) };
    }

    const head = await resolveHead(canonical);
    if (expectedHead && head !== expectedHead) throw new Error("Workspace changed");
    const temp = realpathSync(tmpdir());
    if (temp === canonical || temp.startsWith(canonical + '/')) throw new Error('Unsafe temp directory');
    const parent = await mkdtemp(join(tmpdir(), 'hapi-workspace-'));
    const worktree = join(parent, 'wt');
    try {
        await git(['worktree', 'add', '--detach', worktree, head], canonical);
    } catch (error) {
        await rmdir(parent).catch(() => undefined);
        throw error;
    }
    return { cwd: realpathSync(worktree), head };
}

// Never force-remove a dirty checkout or a user-selected path.
export async function releaseSnapshot(source: string, snapshot: string) {
    await git(['worktree', 'remove', snapshot], source);
    await rmdir(dirname(snapshot));
}
