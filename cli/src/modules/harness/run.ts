import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, mkdtemp, realpath, rm, symlink, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGate } from './approval'
import { type ResolvedBinding } from './catalog'
import { readPiAuth } from './quota'
import { prepareWorkspace, releaseSnapshot } from './workspace'

// Paths are passed as sandbox parameters, never interpolated into the profile.
// Local credentials and writable scratch live outside the worktree.
export function sandboxArgs(root: string, state: string, writable: boolean, auth?: string): string[] {
    const profile = `(version 1)
(allow default)
(deny file-write*)
(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))
(allow file-read-data (subpath (param "ROOT")) (subpath (param "STATE")))
(allow file-write* (subpath (param "STATE")) (literal "/dev/null"))
${auth ? '(allow file-read-data (literal (param "AUTH")))' : ''}
${writable ? '(allow file-write* (subpath (param "ROOT"))) (deny file-write* (subpath (param "GIT")))' : ''}`
    return ['-D', 'ROOT=' + root, '-D', 'STATE=' + state, '-D', 'GIT=' + join(root, '.git'),
        ...(auth ? ['-D', 'AUTH=' + auth] : []), '-p', profile]
}

export function isTimeout(err: unknown): boolean {
    if (!(err instanceof Error)) return false
    const e = err as Error & {killed?: boolean, signal?: string}
    // execFile's timeout kills the child; the callback only runs after exit, so
    // killed + SIGTERM means the process was confirmed to have terminated.
    return e.killed === true && e.signal === 'SIGTERM'
}

// Clean means the isolation worktree is byte-for-byte as prepared: no tracked
// modification, no untracked file, and HEAD still at the prepared commit.
// Any git failure (missing repo, lock, sandbox noise) counts as not clean.
export async function worktreeClean(cwd: string, head: string): Promise<boolean> {
    const git = (args: string[]) => new Promise<string>((resolve, reject) => {
        execFile('/usr/bin/git', ['-C', cwd, ...args], {
            timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
        }, (err, stdout) => err ? reject(err) : resolve(stdout))
    })
    try {
        const porcelain = await git(['status', '--porcelain', '--ignored', '--untracked-files=all'])
        if (porcelain.trim()) return false
        return (await git(['rev-parse', 'HEAD'])).trim() === head
    } catch {
        return false
    }
}

function invoke(args: string[], cwd: string, env: NodeJS.ProcessEnv, prompt: string) {
    return new Promise<{stdout: string, stderr: string}>((resolve, reject) => {
        let expired = false
        const child = execFile('/usr/bin/sandbox-exec', args, {
            cwd, env, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
        }, (err, stdout, stderr) => {
            clearTimeout(timer)
            if (err) reject(expired && child.signalCode === 'SIGTERM' ? err : new Error('Executor failed'))
            else resolve({ stdout, stderr })
        })
        const timer = setTimeout(() => {
            expired = child.kill('SIGTERM')
        }, 300_000)
        child.stdin?.on('error', () => {}).end(prompt)
    })
}

export function readPiResult(stdout: string, binding: ResolvedBinding) {
    let reply: string | undefined
    for (const line of stdout.trim().split('\n')) {
        if (!line) continue
        const event = JSON.parse(line)
        const message = event.message
        if (event.type !== 'message_end' || message?.role !== 'assistant') continue
        if (message.provider !== binding.provider || message.model !== binding.id) throw new Error('Model mismatch')
        reply = message.stopReason === 'stop' ? message.content
            .filter((item: {type: string}) => item.type === 'text')
            .map((item: {text: string}) => item.text).join('\n') : undefined
    }
    if (!reply) throw new Error('Model response unavailable')
    return reply
}

export async function runLocal(binding: ResolvedBinding, version: string, prompt: string, confirm: (challenge: string) => Promise<string>) {
    if (process.platform !== 'darwin' || process.env.HAPI_SESSION_ID || process.env.HAPI_MCP_TOKEN ||
        process.env.HAPI_HARNESS_CHILD) throw new Error('Local operator required')
    const writable = binding.role === 'implement'
    const pi = binding.executor === 'pi'
    if (pi ? binding.provider !== 'zai-coding-cn' : writable || binding.provider !== 'openai') {
        throw new Error('No isolation policy for this binding')
    }
    const session = randomUUID()
    const scope = { session, task: randomUUID(), operation: binding.role + '/' + binding.requested, version }
    const gate = createGate(scope, Date.now() + (process.env.HAPI_PHONE_CHANNEL ? 315_000 : 60_000))
    const source = await prepareWorkspace(process.cwd(), 'review')
    if (source.head !== version) throw new Error('Workspace changed')
    const response = await confirm(JSON.stringify({ ...scope, root: source.cwd, model: binding.id, prompt }))
    const approved = gate.approve({ ...scope, task: response, actor: 'operator', now: Date.now(), version: source.head })
    if (!approved.ok) throw new Error(approved.reason)
    const state = await realpath(await mkdtemp(join(tmpdir(), 'hapi-state-')))
    let snapshot: string | undefined
    try {
        const env: NodeJS.ProcessEnv = {
            HOME: state, TMPDIR: state, PATH: '/opt/homebrew/bin:/usr/bin:/bin', HAPI_HARNESS_CHILD: '1'
        }
        let auth: string | undefined
        if (pi) {
            const entry = (await readPiAuth())?.[binding.provider] as {type?: string, key?: string} | undefined
            if (entry?.type !== 'api_key' || !entry.key) throw new Error('Coding Plan not configured')
            env.ZAI_CODING_CN_API_KEY = entry.key
        } else {
            auth = await realpath(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'))
            const account = JSON.parse(await readFile(auth, 'utf8'))
            if (account.auth_mode !== 'chatgpt' || account.OPENAI_API_KEY || !account.tokens?.access_token) {
                throw new Error('ChatGPT sign-in required')
            }
            await symlink(auth, join(state, 'auth.json'))
            env.CODEX_HOME = state
            for (const key of ['HTTP_PROXY','HTTPS_PROXY','NO_PROXY']) if (process.env[key]) env[key] = process.env[key]
        }
        const work = await prepareWorkspace(source.cwd, 'implement', version)
        snapshot = work.cwd
        if (writable) console.error(JSON.stringify({ worktree: work.cwd }))
        if (work.head !== version || !(await stat(work.cwd)).isDirectory()) throw new Error('Workspace changed')
        const command = pi
            ? ['/opt/homebrew/bin/pi', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files',
                '--no-approve', '--no-session', '--tools', writable ? 'read,edit,write' : 'read',
                '--mode', 'json', '--provider', binding.provider, '--model', binding.id, '--thinking', 'off', '-p']
            : ['/opt/homebrew/bin/codex', 'exec', '--ignore-user-config', '--disable', 'multi_agent',
                '--disable', 'shell_tool', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-m', binding.id, '-']
        const args = [...sandboxArgs(work.cwd, state, writable, auth), ...command]
        let result: {stdout: string, stderr: string}
        try {
            result = await invoke(args, work.cwd, env, prompt)
        } catch (err) {
            // Structured failure receipt: only for a confirmed timeout whose
            // isolation worktree is completely unchanged. Everything else stays
            // a closed failure; never auto-retry.
            if (pi && isTimeout(err) && await worktreeClean(work.cwd, version)) {
                return { status: 'timeout-clean' as const, head: work.head, effective: binding.id, cwd: work.cwd }
            }
            throw new Error('Isolated executor failed')
        }
        const {stdout, stderr} = result
        const effective = pi ? binding.id : /^model: (\S+)$/m.exec(stderr)?.[1]
        if (effective !== binding.id) throw new Error('Model mismatch')
        const reply = pi ? readPiResult(stdout, binding) : stdout.trim()
        if (!reply) throw new Error('Model response unavailable')
        return { ...binding, effective, head: work.head, ...(writable ? { cwd: work.cwd } : {}), reply }
    } finally {
        gate.end()
        await rm(state, { recursive: true, force: true })
        if (snapshot && !writable) await releaseSnapshot(source.cwd, snapshot)
    }
}
