import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { phoneInvoke } from './phoneInvoke'

const ROLE = 'review'
const HEAD = 'dead'.repeat(10)
const BINDING = 'codex/openai/gpt-6-luna'
const INPUT = '手机审批的提示词'
function makeHome(mode: string): string {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-phone-home-')))
    writeFileSync(join(home, 'hapi'), `#!/usr/bin/env bun
const [, , , , role, head, binding] = process.argv
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = join(import.meta.dir, 'approvals', process.env.HAPI_PHONE_CHANNEL)
const prompt = await new Response(Bun.stdin.stream()).text()
if ('${mode}' === 'none') { await Bun.sleep(60_000); process.exit(0) }
if ('${mode}' === 'exit') process.exit(0)
const task = crypto.randomUUID()
const challenge = { task, version: head, root: process.cwd(), operation: role + '/' + binding,
    model: '${mode}' === 'bad' ? 'wrong-model' : binding.split('/').at(-1), prompt }
const tmp = join(dir, task + '.tmp')
writeFileSync(tmp, JSON.stringify(challenge))
renameSync(tmp, join(dir, task + '.request'))
const deadline = Date.now() + 30_000
let answer: any = null
while (Date.now() < deadline) {
    const path = join(dir, task + '.answer')
    if (existsSync(path)) { answer = JSON.parse(readFileSync(path, 'utf8')); break }
    await Bun.sleep(50)
}
if (!answer) { console.error('no answer'); process.exit(3) }
const mode = statSync(join(dir, task + '.answer')).mode & 0o777
console.log(JSON.stringify({ status: answer.decision === 'approved' ? 'ok' : 'denied',
    decision: answer.decision, task: answer.task, prompt, mode }))
`, { mode: 0o755 })
    return home
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-phone-root-')))
afterAll(() => rmSync(root,{recursive:true,force:true}))
const authorize = async (_role: string, _binding: string, _prompt: string) => true

async function run(mode: string, auth = authorize) {
    const home = makeHome(mode)
    try {
        return await phoneInvoke(home, root, ['run', ROLE, HEAD, BINDING], INPUT, auth)
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
}

test('approved run relays the challenge, answers 0600 and returns CLI JSON', async () => {
    let seen: { role: string, binding: string, prompt: string } | undefined
    const result = await run('ok', async (role, binding, prompt) => {
        seen = { role, binding, prompt }
        return true
    })
    expect(seen).toEqual({ role: ROLE, binding: BINDING, prompt: INPUT })
    expect(result).toMatchObject({ status: 'ok', decision: 'approved', prompt: INPUT })
    expect(String((result as { task: string }).task)).toMatch(/^[0-9a-f-]{36}$/)
    expect((result as { mode: number }).mode).toBe(0o600)
    expect(existsSync(join(root, 'approvals'))).toBe(false)
})

test('denied run still answers and returns CLI JSON', async () => {
    const result = await run('ok', async () => false)
    expect(result).toMatchObject({ status: 'denied', decision: 'denied' })
})

test('mismatched challenge is rejected without authorizing', async () => {
    let called = false
    await expect(run('bad', async () => { called = true; return true }))
        .rejects.toThrow('Challenge model mismatch')
    expect(called).toBe(false)
})

test('CLI exit before request does not dead-wait', async () => {
    await expect(run('exit')).rejects.toThrow('exited before requesting approval')
})

test('missing request times out and cleans up', async () => {
    const home = makeHome('none')
    const before = process.env.HAPI_PHONE_TIMEOUT_MS
    process.env.HAPI_PHONE_TIMEOUT_MS = '1000'
    try {
        await expect(phoneInvoke(home, root, ['run', ROLE, HEAD, BINDING], INPUT, authorize))
            .rejects.toThrow('Timed out waiting')
        expect(readdirSync(join(home, 'approvals')).length).toBe(0)
    } finally {
        if (before) process.env.HAPI_PHONE_TIMEOUT_MS = before
        else delete process.env.HAPI_PHONE_TIMEOUT_MS
        rmSync(home, { recursive: true, force: true })
    }
}, 15000)

test('non-run commands are refused without spawning', async () => {
    const home = makeHome('ok')
    try {
        await expect(phoneInvoke(home, root, ['quota'], '', authorize)).rejects.toThrow('Unsupported')
        await expect(phoneInvoke(home, root, ['run', ROLE], INPUT, authorize)).rejects.toThrow('Unsupported')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})
