import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

const readFileMock = vi.fn()
vi.mock('node:fs/promises', () => ({ readFile: (...args: unknown[]) => readFileMock(...args) }))

const osHome = vi.hoisted(() => ({ value: '/Users/tester' }))
vi.mock('node:os', () => ({ homedir: () => osHome.value }))

const probeCodexQuotaMock = vi.fn()
vi.mock('@/agent/agentQuotas', () => ({ probeCodexQuota: (...args: unknown[]) => probeCodexQuotaMock(...args) }))

const executeTemplateMock = vi.fn()
vi.mock('@/usageQuery/execute', async (importOriginal) => {
    const original = await importOriginal<typeof import('@/usageQuery/execute')>()
    return {
        ...original,
        executeUsageQueryTemplate: (...args: unknown[]) => executeTemplateMock(...args),
        UsageQueryExecutionError: original.UsageQueryExecutionError
    }
})

import { quota, toAccounts } from './quota'

const PI_HOME = '/tmp/test-pi-home'
const CODEX_HOME = '/tmp/test-codex-home'
const PI_AUTH_PATH = `${PI_HOME}/auth.json`
const CODEX_AUTH_PATH = `${CODEX_HOME}/auth.json`

function mockFiles(files: Record<string, string>): void {
    readFileMock.mockImplementation(async (path: unknown) => {
        const content = files[path as string]
        if (content === undefined) throw new Error('ENOENT')
        return content
    })
}

function codexAccount(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        agent: 'codex',
        available: true,
        status: 'ok',
        accountLabel: null,
        planLabel: null,
        buckets: [
            { id: 'a', label: 'x', window: '5h', usedPercent: 40, remainingPercent: 60, resetsAt: 1700000000000 },
            { id: 'b', label: 'y', window: 'weekly', usedPercent: 10, remainingPercent: 90, resetsAt: 1700000000000 }
        ],
        note: null,
        updatedAt: 1111,
        ...overrides
    }
}

beforeEach(() => {
    vi.resetModules()
    readFileMock.mockReset()
    probeCodexQuotaMock.mockReset().mockResolvedValue(codexAccount())
    executeTemplateMock.mockReset().mockResolvedValue({
        agent: 'pi',
        templateId: 'zhipu-coding-plan',
        status: 'success',
        fiveHour: { usedPercent: 1, resetsAt: null },
        sevenDay: { usedPercent: 2, resetsAt: null },
        queriedAt: 9999,
        stale: false
    })
    vi.stubEnv('PI_CODING_AGENT_DIR', PI_HOME)
    vi.stubEnv('CODEX_HOME', CODEX_HOME)
})

afterEach(() => vi.unstubAllEnvs())

describe('harness quota', () => {
    it('returns ok windows from the zhipu-coding template with the fixed base URL', async () => {
        mockFiles({ [PI_AUTH_PATH]: JSON.stringify({ 'zai-coding-cn': { type: 'api_key', key: 'test-key-123' } }) })
        executeTemplateMock.mockResolvedValue({
            agent: 'pi',
            templateId: 'zhipu-coding-plan',
            status: 'success',
            fiveHour: { usedPercent: 25, resetsAt: 1700000000000 },
            sevenDay: { usedPercent: 5, resetsAt: 1700000000000 },
            queriedAt: 2222,
            stale: false
        })

        const result = await quota({ now: 3333 })

        expect(result.status).toBe('ok')
        expect(result.checkedAt).toBe(3333)
        expect(result.queriedAt).toBe(2222)
        expect(result.fiveHour).toEqual({ usedPercent: 25, resetsAt: 1700000000000 })
        expect(result.sevenDay).toEqual({ usedPercent: 5, resetsAt: 1700000000000 })
        expect(executeTemplateMock as Mock).toHaveBeenCalledTimes(1)
        const [agent, template, credentials, options] = (executeTemplateMock as Mock).mock.calls[0]
        expect(agent).toBe('pi')
        expect(template.id).toBe('zhipu-coding-plan')
        expect(credentials.baseUrl).toBe('https://open.bigmodel.cn')
        expect(credentials.apiKey).toBe('test-key-123')
        expect(options.fetchImpl).toBeUndefined()
    })

    it('reports unauthenticated when the zai entry is missing and unavailable without auth file', async () => {
        mockFiles({ [PI_AUTH_PATH]: JSON.stringify({ other: {} }) })
        expect((await quota()).status).toBe('unauthenticated')

        mockFiles({ [PI_AUTH_PATH]: JSON.stringify({ 'zai-coding-cn': { type: 'oauth', key: 'x' } }) })
        expect((await quota()).status).toBe('unauthenticated')

        mockFiles({})
        const missing = await quota()
        expect(missing.status).toBe('unavailable')
        expect(missing.queriedAt).toBeNull()
        expect(executeTemplateMock).not.toHaveBeenCalled()
    })

    it('maps execution failures to error without leaking messages', async () => {
        mockFiles({ [PI_AUTH_PATH]: JSON.stringify({ 'zai-coding-cn': { type: 'api_key', key: 'k' } }) })
        executeTemplateMock.mockRejectedValue(new (await import('@/usageQuery/execute')).UsageQueryExecutionError('HTTP 401 secret-path /home/x'))
        const result = await quota()
        expect(result.status).toBe('error')
        expect(JSON.stringify(result)).not.toContain('secret-path')
        expect(result.queriedAt).toBeNull()
        expect(result.fiveHour).toBeNull()
        expect(result.sevenDay).toBeNull()
    })

    it('dedups Pi codex OAuth against native Codex only on matching local account ids', async () => {
        const auth = {
            'zai-coding-cn': { type: 'api_key', key: 'k' },
            'openai-codex': { type: 'oauth', account_id: 'acct-shared' }
        }
        mockFiles({
            [PI_AUTH_PATH]: JSON.stringify(auth),
            [CODEX_AUTH_PATH]: JSON.stringify({ tokens: { account_id: 'acct-shared' } })
        })
        expect((await quota()).codexDeduped).toBe(true)

        // Same provider but different local account id: never dedup.
        mockFiles({
            [PI_AUTH_PATH]: JSON.stringify(auth),
            [CODEX_AUTH_PATH]: JSON.stringify({ tokens: { account_id: 'acct-other' } })
        })
        expect((await quota()).codexDeduped).toBe(false)

        // Missing either local id: no proof, no dedup.
        mockFiles({ [PI_AUTH_PATH]: JSON.stringify(auth) })
        expect((await quota()).codexDeduped).toBe(false)

        mockFiles({
            [PI_AUTH_PATH]: JSON.stringify({ 'openai-codex': { type: 'oauth', account_id: 'acct-shared' } }),
            [CODEX_AUTH_PATH]: JSON.stringify({ tokens: { account_id: 'acct-shared' } })
        })
        expect((await quota()).codexDeduped).toBe(true)
    })

    it('exposes numeric codex windows only, without labels or notes', async () => {
        mockFiles({ [PI_AUTH_PATH]: JSON.stringify({ 'zai-coding-cn': { type: 'api_key', key: 'k' } }) })
        probeCodexQuotaMock.mockResolvedValue(codexAccount({
            status: 'error',
            note: 'boom at /Users/someone',
            accountLabel: 'someone@example.com'
        }))

        const result = await quota()
        expect(result.codex?.status).toBe('error')
        expect(result.codex?.updatedAt).toBe(1111)
        expect(result.codex?.windows).toEqual([
            { window: '5h', usedPercent: 40, remainingPercent: 60, resetsAt: 1700000000000 },
            { window: 'weekly', usedPercent: 10, remainingPercent: 90, resetsAt: 1700000000000 }
        ])
        const serialized = JSON.stringify(result)
        expect(serialized).not.toContain('example.com')
        expect(serialized).not.toContain('boom')
        expect(serialized).not.toContain('label')
    })

    it('falls back to the default Pi and Codex homes when env overrides are unset', async () => {
        delete process.env.PI_CODING_AGENT_DIR
        delete process.env.CODEX_HOME
        mockFiles({
            '/Users/tester/.pi/agent/auth.json': JSON.stringify({
                'zai-coding-cn': { type: 'api_key', key: 'k' },
                'openai-codex': { type: 'oauth', account_id: 'acct-shared' }
            }),
            '/Users/tester/.codex/auth.json': JSON.stringify({ tokens: { account_id: 'acct-shared' } })
        })
        const result = await quota()
        expect(result.status).toBe('ok')
        expect(result.codexDeduped).toBe(true)
    })
})

it('includes a shared Codex window only once and keeps unverified identities unknown', async () => {
    mockFiles({
        [PI_AUTH_PATH]: JSON.stringify({'openai-codex': {type:'oauth',accountId:'matching-private-id'}}),
        [CODEX_AUTH_PATH]: JSON.stringify({tokens:{account_id:'matching-private-id'}})
    })
    const shared = toAccounts(await quota())
    expect(shared.accounts.map(a=>a.agent)).toEqual(['pi','codex'])
    expect(shared.accounts.flatMap(a=>a.buckets)).toHaveLength(2)
    expect(shared.accounts[1]?.buckets[0]?.label).toBe('Codex + Pi')
    expect(JSON.stringify(shared)).not.toContain('matching-private-id')
    mockFiles({[PI_AUTH_PATH]:JSON.stringify({'openai-codex':{type:'oauth',accountId:'other'}})})
    const different = toAccounts(await quota())
    expect(different.accounts[2]).toMatchObject({status:'unavailable',buckets:[]})
})

it('does not expose failed probe output or invalid data', async () => {
    mockFiles({})
    probeCodexQuotaMock.mockRejectedValueOnce(new Error('private text'))
    const response = toAccounts(await quota())
    expect(response.accounts[1]?.status).toBe('error')
    expect(JSON.stringify(response)).not.toContain('private text')
    probeCodexQuotaMock.mockResolvedValueOnce(codexAccount({buckets:[{usedPercent:Infinity, remainingPercent:-1}]}))
    expect(toAccounts(await quota()).accounts[1]?.buckets).toEqual([])
})

it('never advertises a partial or malformed Coding Plan as available', async () => {
    mockFiles({ [PI_AUTH_PATH]: JSON.stringify({ 'zai-coding-cn': { type: 'api_key', key: 'dummy' } }) })
    const good = { usedPercent: 0, resetsAt: 2000 }
    for (const bad of [null, { usedPercent: NaN }, { usedPercent: -1 }, { usedPercent: 101 }]) {
        for (const [fiveHour, sevenDay] of [[bad, good], [good, bad]]) {
            executeTemplateMock.mockResolvedValueOnce({ fiveHour, sevenDay, queriedAt: 1000 })
            const accounts = toAccounts(await quota()).accounts
            expect(accounts[0]).toMatchObject({ status: 'error', available: false, buckets: [] })
            expect(accounts[1]?.status).toBe('ok')
        }
    }
})
