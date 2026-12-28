import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { WindowSample } from './budget'

// Only the local, operator-selected personal Hub. Never forward a token on redirect.
export async function intake(home: string, session: string, marker: string, since = 0) {
    const base = 'http://127.0.0.1:13006/api/'
    const accessToken = z.string().min(1).parse(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')).cliApiToken)
    async function request(path: string, options: RequestInit) {
        const response = await fetch(base + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) })
        if (!response.ok) throw new Error('Hub request failed')
        return response.json()
    }
    const { token } = z.object({ token: z.string().min(1) }).parse(await request('auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken })
    }))
    const page = await request('sessions/' + encodeURIComponent(session) + '/messages', {
        headers: { Authorization: 'Bearer ' + token }
    })
    return selectMessage(z.object({ messages: z.array(z.unknown()) }).parse(page).messages, marker, since)
}

export function selectMessage(messages: unknown[], marker: string, since = 0) {
    if (!/^[A-Z][A-Z0-9-]{2,48}$/.test(marker)) throw new Error('Invalid marker')
    const schema = z.object({
        id: z.string().min(1), createdAt: z.number().optional(),
        content: z.object({
            role: z.literal('user'),
            meta: z.object({ sentFrom: z.literal('webapp') }),
            content: z.object({ type: z.literal('text'), text: z.string().max(8000) })
        })
    })
    const found = messages.flatMap(m => {
        const parsed = schema.safeParse(m)
        if (!parsed.success || (parsed.data.createdAt ?? 0) < since) return []
        const text = parsed.data.content.content.text.trim()
        return text.startsWith(marker + ' ') ? [{ id: parsed.data.id, text }] : []
    })
    if (found.length !== 1) throw new Error('Expected exactly one matching Hub message')
    return found[0]!
}

const windowSchema = z.object({ usedPercent: z.number().min(0).max(100), resetsAt: z.number().positive() })
export function samples(raw: unknown): WindowSample[] {
    const data = z.record(z.string(), z.unknown()).parse(raw)
    const result: WindowSample[] = []
    const pi = z.object({ status: z.literal('ok'), queriedAt: z.number(), fiveHour: windowSchema,
        sevenDay: windowSchema }).safeParse(data)
    if (pi.success) {
        for (const window of ['fiveHour', 'sevenDay'] as const) {
            result.push({ pool: 'pi', window, sampledAt: pi.data.queriedAt, ...pi.data[window] })
        }
    }
    const native = z.object({ status: z.literal('ok'), updatedAt: z.number(),
        windows: z.array(windowSchema.extend({ window: z.string().min(1) })).min(1) }).safeParse(data.codex)
    if (native.success) {
        for (const w of native.data.windows) result.push({ pool: 'codex', sampledAt: native.data.updatedAt, ...w })
    }
    return result
}

// The installed CLI owns the controlling terminal and validates every actual model.
// No prompt or credential goes into argv. Do not retry a command with an uncertain outcome.
export function invoke(home: string, args: string[], input?: string, cwd = process.cwd()): unknown {
    return JSON.parse(execFileSync(join(home, 'hapi'), ['harness', ...args], {
        // Bound discovery only. A timed out write cannot safely be repeated.
        timeout: args[0] === 'models' || args[0] === 'quota' ? 45_000 : undefined,
        cwd, input: input ?? '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 8 * 1024 * 1024
    }))
}
