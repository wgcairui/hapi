import { test, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Ledger } from './ledger'
import { parsePlan, parseReview, verifiedTask } from './verified'

type Result = { effective: string, reply: string, cwd?: string }

const APPROVE = '{"kind":"approve","reason":"变更与证据一致"}'
const PLAN = '{"kind":"plan","reason":"在边界处补齐处理，保持最小改动"}'
const block = (reason: string, kind: 'implementation' | 'tests' | 'business' | 'evidence' | 'permission' = 'implementation') =>
    JSON.stringify({ kind, reason })

interface Fixture {
    ledger: Ledger
    task: string
    head: string
    root: string
    repair: string
    calls: string[]
    prompts: Record<string, string>
    replies: Record<string, string>
    run: (role: string, prompt: string, trigger: string, key: string) => Promise<Result>
    close: () => void
}

const REASON = '测试已覆盖，修复缺少边界条件处理，需补齐'

async function fixture(replyFor: (key: string) => string, onRework?: (repair: string) => void): Promise<Fixture> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-verified-')))
    const repair = root + '-repair'
    const ledger = new Ledger(':memory:')
    const task = ledger.createTask().id
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd: root, env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8'
    }).trim()
    git('init', '-q')
    writeFileSync(join(root, 'x.ts'), 'export const x = 1')
    writeFileSync(join(root, 'x.test.ts'), '// suite\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
    const head = git('rev-parse', 'HEAD')
    git('worktree', 'add', '-q', '--detach', repair, head)
    // Regression-first round: failing suite in the main checkout, candidate fix in the worktree.
    writeFileSync(join(root, 'x.test.ts'),
        "// suite\nimport {test,expect} from 'bun:test'; import {x} from './x'; test('value',()=>expect(x).toBe(2))")
    writeFileSync(join(repair, 'x.ts'), 'export const x = 2')
    const calls: string[] = []
    const prompts: Record<string, string> = {}
    const run = async (role: string, prompt: string, _trigger: string, key: string): Promise<Result> => {
        calls.push(key)
        prompts[key] = prompt
        if (key === 'implement-rework') onRework?.(repair)
        ledger.addStep(task, { key })
        ledger.acceptStep(task, key)
        // Plan steps answer with a plan receipt; tests override by returning
        // something other than APPROVE for the 'plan' key.
        const reply = key === 'plan' ? (replyFor('plan') === APPROVE ? PLAN : replyFor('plan')) : replyFor(key)
        return { effective: role, reply, cwd: key === 'regression' ? root : repair }
    }
    return {
        ledger, task, head, root, repair, calls, prompts, replies: {}, run,
        close: () => { ledger.close(); rmSync(repair, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }) }
    }
}

const accepted = (f: Fixture) => JSON.parse(f.ledger.getStep(f.task, 'verified')!.result!) as {
    check: string, reviewer: string, implementKey: string, checkKey: string, reviewKey: string
}


test('parseReview accepts the six kinds and rejects malformed receipts', () => {
    for (const kind of ['approve', 'implementation', 'tests', 'evidence', 'business', 'permission'] as const) {
        expect(parseReview(JSON.stringify({ kind, reason: 'r' }))).toEqual({ kind, reason: 'r' })
    }
    expect(parseReview('{"kind":"approve","reason":""}')).toEqual({ kind: 'approve', reason: '' })
    expect(parseReview('```json\n{"kind":"approve","reason":"ok"}\n```')).toEqual({ kind: 'approve', reason: 'ok' })
    expect(parseReview('  {"kind":"business","reason":" x "}  ')).toEqual({ kind: 'business', reason: ' x ' })
    const bad = [
        'APPROVE', 'BLOCK\nreason', '', '{}', 'not json', '{"kind":"APPROVE","reason":"r"}',
        '{"kind":"unknown","reason":"r"}', '{"kind":"approve"}', '{"kind":"implementation"}',
        '{"kind":"implementation","reason":"  "}', '{"kind":"approve","reason":"r","extra":1}',
        '["approve"]', '{"kind":"approve","reason":1}',
    ]
    for (const reply of bad) expect(() => parseReview(reply)).toThrow(/Malformed review receipt/)
})

test('parsePlan accepts plan receipts and rejects blocking without reason', () => {
    expect(parsePlan('{"kind":"plan","reason":"改边界"}')).toEqual({ kind: 'plan', reason: '改边界' })
    expect(parsePlan('{"kind":"permission","reason":"缺权限"}')).toEqual({ kind: 'permission', reason: '缺权限' })
    expect(parsePlan('{"kind":"plan","reason":""}')).toEqual({ kind: 'plan', reason: '' })
    for (const reply of ['plan text', '{"kind":"plan"}', '{"kind":"business","reason":""}', '{"kind":"plan","reason":"r","extra":0}']) {
        expect(() => parsePlan(reply)).toThrow(/Malformed plan receipt/)
    }
})

for (const { name, replyFor, onRework, expected } of [
    {
        name: 'approve receipt accepts without rework',
        replyFor: () => APPROVE,
        onRework: undefined,
        expected: { calls: ['regression', 'plan', 'implement', 'review'], keys: { implementKey: 'implement', checkKey: 'check-3', reviewKey: 'review' } }
    },
    {
        name: 'implementation receipt runs one rework and accepts',
        replyFor: (key: string) => key === 'review' ? block(REASON) : APPROVE,
        onRework: undefined,
        expected: { calls: ['regression', 'plan', 'implement', 'review', 'implement-rework', 'review-rework'], keys: { implementKey: 'implement-rework', checkKey: 'check-4', reviewKey: 'review-rework' } }
    },
] as const) {
    test.skipIf(process.platform !== 'darwin')(name, async () => {
        const f = await fixture(replyFor, onRework)
        try {
            await verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run)
            expect([...f.calls]).toEqual([...expected.calls])
            expect(accepted(f)).toMatchObject({ reviewer: 'review', ...expected.keys })
            expect(f.ledger.complete(f.task)).toBe(true)
        } finally { f.close() }
    })
}

test.skipIf(process.platform !== 'darwin')('rework prompt carries the real reason and previous diff, check-4 re-verifies', async () => {
    const f = await fixture(key => key === 'review' ? block(REASON) : APPROVE)
    try {
        await verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run)
        const prompt = f.prompts['implement-rework']
        expect(prompt).toContain(REASON)
        for (const key of ['implement', 'implement-rework']) {
            expect(f.prompts[key]?.split('\n').at(-1)).toContain('本次批准范围仅为 x.ts')
        }
        expect(prompt).toContain('+export const x = 2')
        expect(prompt).toContain('禁止新增任何文件')
        expect(f.prompts['review-rework']).toContain('fix x')
        for (const key of ['review', 'review-rework']) {
            expect(f.prompts[key]).toContain('遗漏边界用例')
            expect(f.prompts[key]).toContain('即使同时要修实现，也优先选 tests')
        }
    } finally { f.close() }
})

test.skipIf(process.platform !== 'darwin')('second implementation receipt after rework stops for operator', async () => {
    const f = await fixture(key => key === 'review' ? block(REASON) : key === 'review-rework' ? block('仍然阻塞') : APPROVE)
    try {
        await expect(verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run))
            .rejects.toThrow('Independent review requires operator')
        expect(f.calls).toEqual(['regression', 'plan', 'implement', 'review', 'implement-rework', 'review-rework'])
        expect(f.ledger.getStep(f.task, 'verified')).toMatchObject({ status: 'ready', result: null })
        expect(f.ledger.complete(f.task)).toBe(false)
    } finally { f.close() }
})

test.skipIf(process.platform !== 'darwin')('malformed reply never reworks', async () => {
    const f = await fixture(key => key === 'review' ? 'BLOCK' : APPROVE)
    try {
        await expect(verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run))
            .rejects.toThrow('Malformed review receipt: not a JSON object')
        expect(f.calls).toEqual(['regression', 'plan', 'implement', 'review'])
    } finally { f.close() }
})

test.skipIf(process.platform !== 'darwin')('failed check-4 after rework stops for operator', async () => {
    const f = await fixture(key => key === 'review' ? block(REASON) : APPROVE, repair => {
        writeFileSync(join(repair, 'x.ts'), 'export const x = 3')
    })
    try {
        await expect(verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run))
            .rejects.toThrow('Attempt limit; operator decision required')
        expect(f.calls).toEqual(['regression', 'plan', 'implement', 'review', 'implement-rework'])
    } finally { f.close() }
})

test.skipIf(process.platform !== 'darwin')('incorrect assertion requires a separately authorized red regression before rework', async () => {
    const f = await fixture(key => key === 'review' ? block('测试断言错误', 'tests') : APPROVE)
    try {
        await verifiedTask(f.ledger,f.task,'s',f.head,'x.ts','fix x',async (role,prompt,trigger,key) => {
            const result = await f.run(role,prompt,trigger,key)
            if (key === 'regression-rework') return { ...result, cwd: f.root }
            return result
        })
        expect(f.calls.slice(-3)).toEqual(['regression-rework','implement-rework','review-rework'])
        expect(JSON.parse(f.ledger.getStep(f.task,'check-5')!.result!).passed).toBe(false)
        expect(accepted(f)).toMatchObject({ testKey:'regression-rework' })
    } finally { f.close() }
})

for (const kind of ['evidence', 'business', 'permission'] as const) {
    test.skipIf(process.platform !== 'darwin')(kind + ' receipt stops for operator without any rework', async () => {
        const f = await fixture(key => key === 'review' ? block('原因：' + kind, kind) : APPROVE)
        try {
            await expect(verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run))
                .rejects.toThrow('Independent review requires operator: ' + kind)
            expect(f.calls).toEqual(['regression', 'plan', 'implement', 'review'])
            expect(f.ledger.getStep(f.task, 'verified')).toMatchObject({ status: 'ready', result: null })
        } finally { f.close() }
    })
}

test.skipIf(process.platform !== 'darwin')('plan receipt with non-plan kind blocks planning and plan prompt demands JSON', async () => {
    const f = await fixture(key => key === 'plan' ? '{"kind":"business","reason":"需求本身有问题"}' : APPROVE)
    try {
        await expect(verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run))
            .rejects.toThrow('Planning blocked: business')
        expect(f.calls).toEqual(['regression', 'plan'])
        expect(f.prompts['plan']).toContain('只读规划')
        expect(f.prompts['plan']).toContain('{"kind":"plan|business|permission"')
    } finally { f.close() }
})

test.skipIf(process.platform !== 'darwin')('plan prompt demands JSON and review prompt demands receipt schema', async () => {
    const f = await fixture(() => APPROVE)
    try {
        await verifiedTask(f.ledger, f.task, 's', f.head, 'x.ts', 'fix x', f.run)
        expect(f.prompts['plan']).toContain('{"kind":"plan|business|permission"')
        expect(f.prompts['review']).toContain('"kind":"…"')
        expect(f.prompts['review']).toContain('approve=符合要求且无阻塞问题')
        expect(f.prompts['review-rework']).toBeUndefined()
    } finally { f.close() }
})
