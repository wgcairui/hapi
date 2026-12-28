import { randomUUID } from 'node:crypto'
import { mkdir, link, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const POLL_MS = 250

interface Challenge {
    task: string
    version: string
    root: string
    operation: string
    model: string
    prompt: string
}

function parseChallenge(raw: string, expect: {
    head: string, root: string, operation: string, binding: string, prompt: string
}): Challenge {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        throw new Error('Challenge is not valid JSON')
    }
    if (typeof value !== 'object' || value === null) throw new Error('Challenge must be a JSON object')
    const fields = Object.entries(value as Record<string, unknown>)
        .filter(([key]) => ['task', 'version', 'root', 'operation', 'model', 'prompt'].includes(key))
    const challenge = Object.fromEntries(fields) as unknown as Challenge
    for (const key of ['task', 'version', 'root', 'operation', 'model', 'prompt'] as const) {
        if (typeof challenge[key] !== 'string' || !challenge[key]) throw new Error('Challenge field missing: ' + key)
    }
    if (!UUID.test(challenge.task)) throw new Error('Challenge task is not a valid UUID')
    if (challenge.version !== expect.head) throw new Error('Challenge version mismatch')
    if (challenge.root !== expect.root) throw new Error('Challenge root mismatch')
    if (challenge.operation !== expect.operation) throw new Error('Challenge operation mismatch')
    if (challenge.model !== expect.binding.split('/').at(-1)) throw new Error('Challenge model mismatch')
    if (challenge.prompt !== expect.prompt) throw new Error('Challenge prompt mismatch')
    return challenge
}

async function findRequest(dir: string): Promise<string | undefined> {
    const names = (await readdir(dir)).filter(name => name.endsWith('.request'))
    if (names.length > 1) throw new Error('Expected exactly one approval request')
    return names[0] ? join(dir, names[0]) : undefined
}

async function awaitRequest(dir: string, proc: Bun.Subprocess<'pipe', 'pipe', 'inherit'>, expect: {
    head: string, root: string, operation: string, binding: string, prompt: string
}): Promise<{ challenge: Challenge, raw: string }> {
    const deadline = Date.now() + (Number(process.env.HAPI_PHONE_TIMEOUT_MS) || 120_000)
    while (Date.now() < deadline) {
        if (proc.exitCode !== null || proc.signalCode !== null) {
            throw new Error('Harness CLI exited before requesting approval')
        }
        const path = await findRequest(dir)
        if (path) {
            const raw = await readFile(path, 'utf8')
            try {
                return { challenge: parseChallenge(raw, expect), raw }
            } catch (error) {
                if (error instanceof Error && error.message === 'Challenge is not valid JSON') continue
                throw error
            }
        }
        await Bun.sleep(POLL_MS)
    }
    throw new Error('Timed out waiting for approval request')
}

// Runs `home/hapi harness run ROLE HEAD BINDING` for the phone channel and
// relays operator approval through an isolated per-channel directory. The CLI
// publishes a unique `<task>.request` challenge; after the authorizer answers,
// a `<task>.answer` is created exclusively (0600) only while the original
// request is still in place. The channel directory is always cleaned up.
export async function phoneInvoke(
    home: string,
    root: string,
    args: string[],
    input: string,
    authorize: (role: string, binding: string, prompt: string) => Promise<boolean>
): Promise<unknown> {
    if (args.length !== 4 || args[0] !== 'run') throw new Error('Unsupported harness command')
    const [, role, head, binding] = args
    const expect = { head: head!, root, operation: role + '/' + binding, binding: binding!, prompt: input }
    const channel = randomUUID()
    const dir = join(home, 'approvals', channel)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const proc = Bun.spawn([join(home, 'hapi'), 'harness', ...args], {
        cwd: root,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
        env: { ...process.env, HAPI_RESIDENT_OPERATOR: '1', HAPI_PHONE_CHANNEL: channel }
    })
    try {
        proc.stdin.write(input)
        await proc.stdin.end()
        const { challenge, raw } = await awaitRequest(dir, proc, expect)
        const decision = (await authorize(role!, binding!, challenge.prompt)) ? 'approved' : 'denied'
        const current = await findRequest(dir)
        if (current !== join(dir, challenge.task + '.request') || await readFile(current, 'utf8') !== raw) {
            throw new Error('Original request is no longer valid')
        }
        // Publish the complete answer atomically. link fails if an answer exists.
        const temp = join(dir, challenge.task + '.pending')
        await writeFile(temp, JSON.stringify({ task: challenge.task, decision }), {flag:'wx',mode:0o600})
        await link(temp,join(dir,challenge.task + '.answer'))
        const stdout = await new Response(proc.stdout).text()
        const code = await proc.exited
        if (code !== 0) throw new Error('Harness CLI failed with exit code ' + code)
        return JSON.parse(stdout)
    } finally {
        if (proc.exitCode === null) proc.kill()
        await rm(dir, { recursive: true, force: true })
    }
}
