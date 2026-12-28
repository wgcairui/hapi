import type {
    UsageQueryAgent,
    UsageQueryAdapter,
    UsageQueryResult,
    UsageQueryTemplate,
    UsageQueryWindow,
    UsageQueryWindowKey,
    UsageQueryWindowSpec
} from '@hapi/protocol/usageQuery'
import {
    USAGE_QUERY_MAX_RESPONSE_BYTES,
    USAGE_QUERY_TIMEOUT_MS
} from '@hapi/protocol/usageQuery'
import type { ResolvedUsageCredentials } from './credentials'

type FetchResponseLike = {
    ok: boolean
    status: number
    headers?: { get(name: string): string | null }
    body?: { getReader(): ReadableStreamDefaultReader<Uint8Array> }
    text(): Promise<string>
}

export type UsageQueryFetch = (
    input: string,
    init: {
        method: string
        headers: Record<string, string>
        signal: AbortSignal
        redirect: 'error'
    }
) => Promise<FetchResponseLike>

export class UsageQueryExecutionError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'UsageQueryExecutionError'
    }
}

function parseNumber(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    if (!trimmed) return null
    const number = Number(trimmed)
    return Number.isFinite(number) ? number : null
}

function isLoopbackHostname(hostname: string): boolean {
    const normalized = hostname.toLowerCase()
    return normalized === 'localhost'
        || normalized === '127.0.0.1'
        || normalized === '[::1]'
        || normalized === '::1'
}

function normalizeBaseUrl(value: string): URL {
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        throw new UsageQueryExecutionError('Base URL is invalid')
    }
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
        throw new UsageQueryExecutionError('Base URL must use HTTPS (loopback HTTP is allowed)')
    }
    if (parsed.username || parsed.password) {
        throw new UsageQueryExecutionError('Base URL must not contain embedded credentials')
    }
    parsed.hash = ''
    parsed.search = ''
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    return parsed
}

function substitute(value: string, credentials: ResolvedUsageCredentials, baseOrigin: string): string {
    return value
        .replaceAll('{{baseUrl}}', credentials.baseUrl.replace(/\/+$/, ''))
        .replaceAll('{{baseOrigin}}', baseOrigin)
        .replaceAll('{{apiKey}}', credentials.apiKey)
}

function resolveRequestUrl(rawUrl: string, credentials: ResolvedUsageCredentials, baseOrigin: string): URL {
    if (rawUrl.includes('{{apiKey}}') || (credentials.apiKey && rawUrl.includes(credentials.apiKey))) {
        throw new UsageQueryExecutionError('API key cannot appear in the request URL')
    }
    const baseUrl = normalizeBaseUrl(credentials.baseUrl)
    const substituted = substitute(rawUrl, credentials, baseOrigin)
    let requestUrl: URL
    try {
        requestUrl = new URL(substituted, baseUrl)
    } catch {
        throw new UsageQueryExecutionError('Request URL is invalid')
    }
    if (requestUrl.origin !== baseUrl.origin) {
        throw new UsageQueryExecutionError('Request URL must use the configured base URL origin')
    }
    if (requestUrl.username || requestUrl.password) {
        throw new UsageQueryExecutionError('Request URL must not contain embedded credentials')
    }
    if (requestUrl.protocol !== 'https:' && !(requestUrl.protocol === 'http:' && isLoopbackHostname(requestUrl.hostname))) {
        throw new UsageQueryExecutionError('Request URL must use HTTPS (loopback HTTP is allowed)')
    }
    return requestUrl
}

function tokenizePath(path: string): string[] | null {
    const tokens: string[] = []
    let cursor = 0
    while (cursor < path.length) {
        if (path[cursor] === '.') {
            cursor += 1
            continue
        }
        if (path[cursor] === '[') {
            const end = path.indexOf(']', cursor + 1)
            if (end < 0 || !/^\d+$/.test(path.slice(cursor + 1, end))) return null
            tokens.push(path.slice(cursor + 1, end))
            cursor = end + 1
            continue
        }
        const start = cursor
        while (cursor < path.length && path[cursor] !== '.' && path[cursor] !== '[') cursor += 1
        if (start === cursor) return null
        tokens.push(path.slice(start, cursor))
    }
    return tokens.length > 0 ? tokens : null
}

/** Resolve the small dot/bracket path syntax used by the safe templates. */
export function getUsageJsonPath(value: unknown, path: string | undefined): unknown {
    if (!path) return undefined
    const tokens = tokenizePath(path.trim())
    if (!tokens) return undefined
    let current: unknown = value
    for (const token of tokens) {
        if (current === null || current === undefined || typeof current !== 'object') return undefined
        if (Array.isArray(current)) {
            const index = Number(token)
            if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return undefined
            current = current[index]
        } else {
            current = (current as Record<string, unknown>)[token]
        }
    }
    return current
}

export function parseResetTimestamp(value: unknown, unit: UsageQueryWindowSpec['resetUnit']): number | null {
    if (unit === 'seconds' || unit === 'milliseconds') {
        const number = parseNumber(value)
        if (number === null || number <= 0) return null
        return unit === 'milliseconds' ? Math.round(number) : Math.round(number * 1000)
    }
    if (typeof value === 'string') {
        const timestamp = Date.parse(value)
        return Number.isFinite(timestamp) ? timestamp : null
    }
    const number = parseNumber(value)
    if (number === null || number <= 0) return null
    if (number >= 1_000_000_000_000) return Math.round(number)
    return Math.round(number * 1000)
}

function clampPercent(value: number): number {
    return Math.min(100, Math.max(0, Math.round(value)))
}

/** Strict decimal percentage string such as `"8%"`. Rejects non-strings, hex, scientific notation, out-of-range values; never rounds or clamps to 100. */
function parseUsedPercent(value: unknown): number | null {
    if (typeof value !== 'string') return null
    const text = value.trim()
    if (!/^\d+(?:\.\d+)?%$/.test(text)) return null
    const number = Number(text.slice(0, -1))
    return Number.isFinite(number) && number >= 0 && number <= 100 ? number : null
}

async function readBoundedResponseText(response: FetchResponseLike): Promise<string> {
    const reader = response.body?.getReader()
    if (!reader) {
        // Test doubles and non-streaming fetch implementations may only expose
        // text(). Production Fetch Responses provide a body stream, so the
        // bounded path is used for real requests.
        const raw = await response.text()
        if (new TextEncoder().encode(raw).byteLength > USAGE_QUERY_MAX_RESPONSE_BYTES) {
            throw new UsageQueryExecutionError('Usage response is too large')
        }
        return raw
    }

    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
        while (true) {
            const next = await reader.read()
            if (next.done) break
            if (!next.value) continue
            totalBytes += next.value.byteLength
            if (totalBytes > USAGE_QUERY_MAX_RESPONSE_BYTES) {
                await reader.cancel()
                throw new UsageQueryExecutionError('Usage response is too large')
            }
            chunks.push(next.value)
        }
    } finally {
        reader.releaseLock()
    }

    const bytes = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
    }
    return new TextDecoder().decode(bytes)
}

/** Convert one response window into the normalized Hapi shape. */
export function normalizeUsageWindow(body: unknown, spec: UsageQueryWindowSpec): UsageQueryWindow | null {
    let percent: number | null = null
    const direct = parseNumber(getUsageJsonPath(body, spec.percentPath))
    if (direct !== null) {
        percent = (spec.percentScale ?? 'percent') === 'ratio' ? direct * 100 : direct
    }

    const limit = parseNumber(getUsageJsonPath(body, spec.limitPath))
    if (percent === null && limit !== null && limit > 0) {
        const used = parseNumber(getUsageJsonPath(body, spec.usedPath))
        const remaining = parseNumber(getUsageJsonPath(body, spec.remainingPath))
        if (used !== null) percent = (used / limit) * 100
        else if (remaining !== null) percent = ((limit - remaining) / limit) * 100
    }
    if (percent === null) return null

    return {
        usedPercent: clampPercent(percent),
        resetsAt: parseResetTimestamp(getUsageJsonPath(body, spec.resetPath), spec.resetUnit)
    }
}

function emptyUsageWindows(): { fiveHour: UsageQueryWindow | null; sevenDay: UsageQueryWindow | null } {
    return { fiveHour: null, sevenDay: null }
}

function normalizeKimiWindows(body: unknown): { fiveHour: UsageQueryWindow | null; sevenDay: UsageQueryWindow | null } {
    return {
        fiveHour: normalizeUsageWindow(body, {
            remainingPath: 'limits[0].detail.remaining',
            limitPath: 'limits[0].detail.limit',
            resetPath: 'limits[0].detail.resetTime',
            resetUnit: 'iso'
        }),
        sevenDay: normalizeUsageWindow(body, {
            remainingPath: 'usage.remaining',
            limitPath: 'usage.limit',
            resetPath: 'usage.resetTime',
            resetUnit: 'iso'
        })
    }
}

function normalizeZenMuxWindows(body: unknown): { fiveHour: UsageQueryWindow | null; sevenDay: UsageQueryWindow | null } {
    return {
        fiveHour: normalizeUsageWindow(body, {
            percentPath: 'data.quota_5_hour.usage_percentage',
            percentScale: 'ratio',
            resetPath: 'data.quota_5_hour.resets_at',
            resetUnit: 'iso'
        }),
        sevenDay: normalizeUsageWindow(body, {
            percentPath: 'data.quota_7_day.usage_percentage',
            percentScale: 'ratio',
            resetPath: 'data.quota_7_day.resets_at',
            resetUnit: 'iso'
        })
    }
}

/**
 * Strict decimal parsing for Zhipu quota fields: only finite numbers and plain
 * decimal strings are accepted — never arrays, booleans, or hex/other radix forms.
 */
function parseZhipuDecimal(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : null
}

/**
 * Zhipu percentages must already be finite and within 0–100 before any
 * normalization; invalid values are never repaired into a usable window.
 */
function normalizeZhipuWindow(item: Record<string, unknown>): UsageQueryWindow | null {
    const percent = parseZhipuDecimal(getUsageJsonPath(item, 'percentage'))
    if (percent === null || percent < 0 || percent > 100) return null
    return {
        usedPercent: clampPercent(percent),
        resetsAt: parseResetTimestamp(getUsageJsonPath(item, 'nextResetTime'), 'milliseconds')
    }
}

function normalizeZhipuWindows(body: unknown): { fiveHour: UsageQueryWindow | null; sevenDay: UsageQueryWindow | null } {
    const limits = getUsageJsonPath(body, 'data.limits')
    if (!Array.isArray(limits)) {
        throw new UsageQueryExecutionError('Usage response is missing a required Zhipu quota window')
    }
    // A duplicate is ambiguous, including when only one copy parses successfully.
    const windows = new Map<number, UsageQueryWindow>()
    for (const item of limits) {
        if (!item || typeof item.type !== 'string') continue
        const type = item.type.toLowerCase()
        if (type !== 'tokens_limit' && type !== 'credit_limit') continue
        const unit = parseZhipuDecimal(item.unit)
        if (unit !== 3 && unit !== 6) continue
        const window = normalizeZhipuWindow(item)
        if (!window || windows.has(unit)) {
            throw new UsageQueryExecutionError('Usage response is missing a required Zhipu quota window')
        }
        windows.set(unit, window)
    }
    const fiveHour = windows.get(3)
    const sevenDay = windows.get(6)
    if (!fiveHour || !sevenDay) {
        throw new UsageQueryExecutionError('Usage response is missing a required Zhipu quota window')
    }
    return { fiveHour, sevenDay }
}

/** Both MiniMax endpoints expose windows under `model_remains[].model_name === 'general'`; bare window objects are not accepted. */
function findMiniMaxGeneralRemain(body: unknown): Record<string, unknown> | null {
    const remains = getUsageJsonPath(body, 'model_remains')
    if (!Array.isArray(remains)) return null
    const general = remains.find((entry) => Boolean(entry) && typeof entry === 'object' && (entry as Record<string, unknown>).model_name === 'general')
    return general ? general as Record<string, unknown> : null
}

function normalizeMiniMaxWindows(body: unknown): { fiveHour: UsageQueryWindow | null; sevenDay: UsageQueryWindow | null } {
    // The legacy endpoint may omit `base_resp`/`interval_status`, but a present non-zero business status must never be reported as success.
    const businessStatus = getUsageJsonPath(body, 'base_resp.status_code')
    if (businessStatus !== undefined && businessStatus !== null && parseNumber(businessStatus) !== 0) {
        throw new UsageQueryExecutionError('Usage provider returned an unexpected business status')
    }
    const item = findMiniMaxGeneralRemain(body)
    if (!item) return emptyUsageWindows()
    const fiveRemaining = parseNumber(item.current_interval_remaining_percent)
    const fiveHour = fiveRemaining === null ? null : {
        usedPercent: clampPercent(100 - fiveRemaining),
        resetsAt: parseResetTimestamp(item.end_time, 'milliseconds')
    }
    const weeklyStatus = parseNumber(item.current_weekly_status)
    const weeklyRemaining = parseNumber(item.current_weekly_remaining_percent)
    const sevenDay = weeklyStatus === 1 && weeklyRemaining !== null ? {
        usedPercent: clampPercent(100 - weeklyRemaining),
        resetsAt: parseResetTimestamp(item.weekly_end_time, 'milliseconds')
    } : null
    return { fiveHour, sevenDay }
}

function normalizeMiniMaxMPlanWindows(body: unknown) {
    // `base_resp.status_code` must be exactly 0; missing or non-zero means the payload is not a successful usage response.
    if (parseNumber(getUsageJsonPath(body, 'base_resp.status_code')) !== 0) {
        throw new UsageQueryExecutionError('Usage provider returned an unexpected business status')
    }
    // Shares the `general` lookup with the legacy endpoint; bare window objects are not accepted.
    const item = findMiniMaxGeneralRemain(body)
    if (!item) return emptyUsageWindows()

    const unlimitedWindows: UsageQueryWindowKey[] = []
    const window = (key: UsageQueryWindowKey, usedPath: string, statusPath: string, resetPath: string): UsageQueryWindow | null => {
        const status = parseNumber(getUsageJsonPath(item, statusPath))
        if (status === 3) {
            unlimitedWindows.push(key)
            return null
        }
        // 2 = exhausted: always 100% used, even if the percent is missing or inconsistent.
        if (status === 2) {
            return { usedPercent: 100, resetsAt: parseResetTimestamp(getUsageJsonPath(item, resetPath), 'milliseconds') }
        }
        // 1 = normal: requires a strict percent string; any other or missing status is unknown.
        if (status !== 1) return null
        const used = parseUsedPercent(getUsageJsonPath(item, usedPath))
        if (used === null) return null
        return { usedPercent: used, resetsAt: parseResetTimestamp(getUsageJsonPath(item, resetPath), 'milliseconds') }
    }
    return {
        fiveHour: window('fiveHour', 'current_interval_used_percent', 'current_interval_status', 'end_time'),
        sevenDay: window('sevenDay', 'current_weekly_used_percent', 'current_weekly_status', 'weekly_end_time'),
        unlimitedWindows
    }
}

function normalizeAdapterWindows(
    body: unknown,
    adapter: UsageQueryAdapter,
    template: UsageQueryTemplate
): Pick<UsageQueryResult, 'fiveHour' | 'sevenDay' | 'unlimitedWindows'> {
    switch (adapter) {
        case 'kimi-coding': return normalizeKimiWindows(body)
        case 'zenmux-subscription': return normalizeZenMuxWindows(body)
        case 'zhipu-coding': return normalizeZhipuWindows(body)
        case 'minimax-coding': return normalizeMiniMaxWindows(body)
        case 'minimax-m-plan': return normalizeMiniMaxMPlanWindows(body)
        case 'json-path':
        default:
            return {
                fiveHour: normalizeUsageWindow(body, template.fiveHour),
                sevenDay: normalizeUsageWindow(body, template.sevenDay)
            }
    }
}

function createAbortSignal(signal: AbortSignal | undefined, timeoutMs: number): {
    signal: AbortSignal
    dispose: () => void
} {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    return {
        signal: controller.signal,
        dispose: () => {
            clearTimeout(timeout)
            signal?.removeEventListener('abort', abort)
            controller.abort()
        }
    }
}

export async function executeUsageQueryTemplate<A extends UsageQueryAgent | 'pi'>(
    agent: A,
    template: UsageQueryTemplate,
    credentials: ResolvedUsageCredentials,
    options: {
        fetchImpl?: UsageQueryFetch
        timeoutMs?: number
        now?: number
    } = {}
): Promise<Omit<UsageQueryResult, 'agent'> & { agent: A }> {
    if (!credentials.baseUrl) throw new UsageQueryExecutionError('Base URL is not configured')
    if (!credentials.apiKey) throw new UsageQueryExecutionError('API key is not configured')

    const fetchImpl = options.fetchImpl ?? (fetch as unknown as UsageQueryFetch)
    const normalizedBase = normalizeBaseUrl(credentials.baseUrl)
    const normalizedCredentials: ResolvedUsageCredentials = {
        ...credentials,
        baseUrl: normalizedBase.toString().replace(/\/+$/, '')
    }
    const requestUrl = resolveRequestUrl(template.request.url, normalizedCredentials, normalizedBase.origin)
    const headers = Object.fromEntries(
        Object.entries(template.request.headers).map(([name, value]) => [name, substitute(value, normalizedCredentials, normalizedBase.origin)])
    )
    const { signal, dispose } = createAbortSignal(undefined, options.timeoutMs ?? USAGE_QUERY_TIMEOUT_MS)
    let response: FetchResponseLike
    try {
        response = await fetchImpl(requestUrl.toString(), {
            method: template.request.method,
            headers,
            redirect: 'error',
            signal
        })
    } catch (error) {
        const timedOut = signal.aborted
        dispose()
        if (timedOut) throw new UsageQueryExecutionError('Usage request timed out')
        throw new UsageQueryExecutionError(error instanceof Error ? error.message : 'Usage request failed')
    }

    try {
        if (!response.ok) throw new UsageQueryExecutionError(`Usage request failed (HTTP ${response.status})`)
        const length = response.headers?.get('content-length')
        if (length && Number(length) > USAGE_QUERY_MAX_RESPONSE_BYTES) {
            throw new UsageQueryExecutionError('Usage response is too large')
        }

        const raw = await readBoundedResponseText(response)

        let body: unknown
        try {
            body = JSON.parse(raw) as unknown
        } catch {
            throw new UsageQueryExecutionError('Usage response was not valid JSON')
        }

        const { fiveHour, sevenDay, unlimitedWindows = [] } = normalizeAdapterWindows(body, template.adapter, template)
        if (!fiveHour && !sevenDay && unlimitedWindows.length === 0) {
            throw new UsageQueryExecutionError('Usage response contained no configured quota windows')
        }

        return {
            agent,
            templateId: template.id,
            status: 'success',
            fiveHour,
            sevenDay,
            queriedAt: options.now ?? Date.now(),
            stale: false,
            ...(unlimitedWindows.length > 0 ? { unlimitedWindows } : {})
        }
    } finally {
        dispose()
    }
}
