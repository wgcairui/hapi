import type { AgentQuotaAccount, AgentQuotasResponse } from '@hapi/protocol/apiTypes'
/**
 * Safe harness quota surface (issue #6).
 *
 * Reports Zhipu GLM Coding Plan usage for the Pi CLI account and the native
 * Codex account as status + timestamps + numeric windows only. No raw errors,
 * provider payloads, credentials, paths, emails or labels are ever returned.
 *
 * The Pi `openai-codex` OAuth entry is deduplicated against the native Codex
 * probe only when a local account id proves both are the same account; equal
 * provider names alone never count as a match.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_USAGE_QUERY_TEMPLATES } from '@hapi/protocol/usageQuery'
import type { UsageQueryWindow } from '@hapi/protocol/usageQuery'
import { probeCodexQuota } from '@/agent/agentQuotas'
import { executeUsageQueryTemplate, UsageQueryExecutionError } from '@/usageQuery/execute'
import type { UsageQueryFetch } from '@/usageQuery/execute'

export type HarnessQuotaStatus = 'ok' | 'unauthenticated' | 'unavailable' | 'error'
export type HarnessQuotaWindow = { usedPercent: number; resetsAt: number | null }

export type HarnessQuotaResult = {
    status: HarnessQuotaStatus
    checkedAt: number
    queriedAt: number | null
    fiveHour: HarnessQuotaWindow | null
    sevenDay: HarnessQuotaWindow | null
    codex: {
        status: HarnessQuotaStatus
        updatedAt: number
        windows: Array<{ window: string | null; usedPercent: number; remainingPercent: number; resetsAt: number | null }>
    } | null
    /** True when Pi's openai-codex OAuth and native Codex were proven to be the same local account. */
    codexDeduped: boolean
    piCodexConfigured: boolean
}

type QuotaOptions = {
    fetchImpl?: UsageQueryFetch
    timeoutMs?: number
    now?: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function toSafeWindow(window: UsageQueryWindow | null): HarnessQuotaWindow | null {
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100) return null
    return {
        usedPercent: window.usedPercent,
        resetsAt: typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) ? window.resetsAt : null
    }
}

function piAuthPath(): string {
    const agentDir = process.env.PI_CODING_AGENT_DIR?.trim()
    return agentDir ? join(agentDir, 'auth.json') : join(homedir(), '.pi', 'agent', 'auth.json')
}

export async function readPiAuth(): Promise<Record<string, unknown> | null> {
    try {
        const parsed: unknown = JSON.parse(await readFile(piAuthPath(), 'utf8'))
        return asRecord(parsed)
    } catch {
        return null
    }
}

/** Local account id of Pi's `openai-codex` OAuth entry, if any. */
function piAccountId(auth: Record<string, unknown> | null): string | null {
    const entry = asRecord(auth?.['openai-codex'])
    if (!entry || nonEmptyString(entry.type) !== 'oauth') return null
    const tokens = asRecord(entry.tokens)
    return nonEmptyString(entry.accountId) ?? nonEmptyString(entry.account_id) ?? nonEmptyString(tokens?.account_id)
}

/** Local account id stored by the native Codex CLI, if any. */
async function readNativeCodexAccountId(): Promise<string | null> {
    const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
    try {
        const parsed: unknown = JSON.parse(await readFile(join(codexHome, 'auth.json'), 'utf8'))
        const tokens = asRecord(asRecord(parsed)?.tokens)
        return nonEmptyString(tokens?.account_id) ?? nonEmptyString(asRecord(parsed)?.account_id)
    } catch {
        return null
    }
}

export async function quota(options: QuotaOptions = {}): Promise<HarnessQuotaResult> {
    const checkedAt = options.now ?? Date.now()

    // Codex side: probe the native CLI and dedup Pi's OAuth entry only on a
    // proven local account id match.
    const [auth, nativeCodexAccountId, codexAccount] = await Promise.all([
        readPiAuth(),
        readNativeCodexAccountId(),
        probeCodexQuota().catch(() => null)
    ])
    const piCodexAccountId = piAccountId(auth)
    const piCodexConfigured = Boolean(auth?.['openai-codex'])
    const codexDeduped = piCodexAccountId !== null && piCodexAccountId === nativeCodexAccountId
    const codexStatusMap: Record<string, HarnessQuotaStatus> = {
        ok: 'ok',
        custom_provider: 'unavailable',
        unauthenticated: 'unauthenticated',
        unavailable: 'unavailable',
        error: 'error'
    }
    const codex = !codexAccount ? null : {
        status: codexStatusMap[codexAccount.status] ?? 'unavailable',
        updatedAt: Number.isFinite(codexAccount.updatedAt) ? codexAccount.updatedAt : checkedAt,
        windows: codexAccount.buckets.filter(bucket => [bucket.usedPercent,bucket.remainingPercent]
            .every(value => Number.isFinite(value) && value >= 0 && value <= 100)).map((bucket) => ({
            window: bucket.window && /^(?:weekly|[0-9]+[mhd])$/.test(bucket.window) ? bucket.window : null,
            usedPercent: bucket.usedPercent,
            remainingPercent: bucket.remainingPercent,
            resetsAt: Number.isFinite(bucket.resetsAt) ? bucket.resetsAt ?? null : null
        }))
    }

    // Zhipu GLM Coding Plan side via the Pi auth entry.
    const zaiEntry = asRecord(auth?.['zai-coding-cn'])
    const apiKey = zaiEntry && zaiEntry.type === 'api_key' ? nonEmptyString(zaiEntry.key) : null
    if (!apiKey) {
        return {
            status: auth === null ? 'unavailable' : 'unauthenticated',
            checkedAt,
            queriedAt: null,
            fiveHour: null,
            sevenDay: null,
            codex,
            codexDeduped, piCodexConfigured
        }
    }

    const template = DEFAULT_USAGE_QUERY_TEMPLATES.find((entry) => entry.id === 'zhipu-coding-plan')
    if (!template) {
        return { status: 'unavailable', checkedAt, queriedAt: null, fiveHour: null, sevenDay: null, codex, codexDeduped, piCodexConfigured }
    }

    try {
        const result = await executeUsageQueryTemplate('pi', template, {
            baseUrl: 'https://open.bigmodel.cn',
            apiKey,
            baseUrlSource: 'config',
            apiKeySource: 'config'
        }, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs, now: options.now })
        const fiveHour = toSafeWindow(result.fiveHour)
        const sevenDay = toSafeWindow(result.sevenDay)
        const valid = fiveHour !== null && sevenDay !== null
        return {
            status: valid ? 'ok' : 'error',
            checkedAt,
            queriedAt: result.queriedAt,
            fiveHour: valid ? fiveHour : null,
            sevenDay: valid ? sevenDay : null,
            codex,
            codexDeduped, piCodexConfigured
        }
    } catch (error) {
        if (!(error instanceof UsageQueryExecutionError)) {
            return { status: 'unavailable', checkedAt, queriedAt: null, fiveHour: null, sevenDay: null, codex, codexDeduped, piCodexConfigured }
        }
        return { status: 'error', checkedAt, queriedAt: null, fiveHour: null, sevenDay: null, codex, codexDeduped, piCodexConfigured }
    }
}

// No invented second allowance when the Pi OAuth identity is unknown.
export function toAccounts(sample: HarnessQuotaResult): AgentQuotasResponse {
    const accounts: AgentQuotaAccount[] = [{
        agent: 'pi', status: sample.status, available: sample.status === 'ok',
        updatedAt: sample.queriedAt ?? sample.checkedAt,
        buckets: [sample.fiveHour, sample.sevenDay].flatMap((data, i) => {
            if (!data || sample.status !== 'ok') return []
            const window = i === 0 ? '5h' : 'weekly'
            return [{ ...data, id: 'zhipu-' + window, label: 'GLM Coding Plan ' + window,
                window, remainingPercent: 100 - data.usedPercent }]
        })
    }]
    const native = sample.codex
    accounts.push({
        agent: 'codex', available: native?.status === 'ok', status: native?.status ?? 'error',
        updatedAt: native?.updatedAt ?? sample.checkedAt,
        buckets: native?.status === 'ok' ? native.windows.map((w, index) => ({
            ...w, id: 'codex-' + index, label: sample.codexDeduped ? 'Codex + Pi' : 'Codex'
        })) : []
    })
    if (sample.piCodexConfigured && !sample.codexDeduped) {
        accounts.push({agent:'pi',available:false,status:'unavailable',updatedAt:sample.checkedAt,
            planLabel:'Pi OpenAI Codex',buckets:[]})
    }
    return { accounts, fetchedAt: Date.now() }
}

let reading: Promise<AgentQuotasResponse> | undefined
let recent: AgentQuotasResponse | undefined
export async function personalQuotas(refresh: boolean): Promise<AgentQuotasResponse> {
    if (!refresh && recent && Date.now() - recent.fetchedAt < 30_000) return recent
    if (!reading) {
        reading = quota().then(sample => recent = toAccounts(sample))
            .catch(() => { throw new Error('Personal quota unavailable') })
            .finally(() => { reading = undefined })
    }
    return reading
}
