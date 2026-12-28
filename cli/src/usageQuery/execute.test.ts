import { describe, expect, it } from 'vitest'
import {
    DEFAULT_USAGE_QUERY_TEMPLATE,
    DEFAULT_USAGE_QUERY_TEMPLATES,
    USAGE_QUERY_MAX_RESPONSE_BYTES,
    UsageQueryTemplateSchema,
    type UsageQueryTemplate
} from '@hapi/protocol/usageQuery'
import {
    executeUsageQueryTemplate,
    getUsageJsonPath,
    normalizeUsageWindow,
    parseResetTimestamp,
    type UsageQueryFetch
} from './execute'
import type { ResolvedUsageCredentials } from './credentials'

const credentials: ResolvedUsageCredentials = {
    baseUrl: 'https://provider.example/api',
    apiKey: 'secret-value',
    baseUrlSource: 'config',
    apiKeySource: 'config'
}

function response(body: unknown, init: { ok?: boolean; status?: number; contentLength?: string } = {}) {
    return {
        ok: init.ok ?? true,
        status: init.status ?? 200,
        headers: { get: (name: string) => name.toLowerCase() === 'content-length' ? (init.contentLength ?? null) : null },
        text: async () => JSON.stringify(body)
    }
}

function makeTemplate(overrides: Partial<UsageQueryTemplate> = {}): UsageQueryTemplate {
    return UsageQueryTemplateSchema.parse({
        ...DEFAULT_USAGE_QUERY_TEMPLATE,
        ...overrides
    })
}

describe('usage query executor', () => {
    it('resolves the restricted dot and numeric bracket path syntax', () => {
        const body = { limits: [{ detail: { remaining: '24' } }] }
        expect(getUsageJsonPath(body, 'limits[0].detail.remaining')).toBe('24')
        expect(getUsageJsonPath(body, 'limits[1].detail.remaining')).toBeUndefined()
        expect(getUsageJsonPath(body, 'limits[0].detail[0]')).toBeUndefined()
        expect(getUsageJsonPath(body, 'limits[0].detail.remaining; evil')).toBeUndefined()
    })

    it('normalizes the built-in Kimi-style remaining/limit windows', async () => {
        const template = DEFAULT_USAGE_QUERY_TEMPLATES.find((item) => item.id === 'kimi-coding-plan')!
        const reset = '2026-09-07T00:00:00.000Z'
        const fetchImpl: UsageQueryFetch = async (url, init) => {
            expect(url).toBe('https://provider.example/coding/v1/usages')
            expect(init.method).toBe('GET')
            expect(init.headers.Authorization).toBe('Bearer secret-value')
            return response({
                limits: [{ detail: { remaining: 25, limit: 100, resetTime: reset } }],
                usage: { remaining: 900, limit: 1000, resetTime: reset }
            })
        }

        const result = await executeUsageQueryTemplate('claude', template, credentials, { fetchImpl, now: 123 })
        expect(result).toMatchObject({
            agent: 'claude',
            templateId: template.id,
            status: 'success',
            fiveHour: { usedPercent: 75, resetsAt: Date.parse(reset) },
            sevenDay: { usedPercent: 10, resetsAt: Date.parse(reset) },
            queriedAt: 123,
            stale: false
        })
    })

    it('normalizes a configured base URL before appending the template path', async () => {
        const template = DEFAULT_USAGE_QUERY_TEMPLATES.find((item) => item.id === 'kimi-coding-plan')!
        const fetchImpl: UsageQueryFetch = async (url) => {
            expect(url).toBe('https://provider.example/coding/v1/usages')
            return response({ usage: { remaining: 1, limit: 2 } })
        }
        const result = await executeUsageQueryTemplate('claude', template, {
            ...credentials,
            baseUrl: 'https://provider.example/api/?ignored=query#fragment'
        }, { fetchImpl })
        expect(result.sevenDay?.usedPercent).toBe(50)
    })

    it('supports direct ratio percentages and clamps them to the normalized range', () => {
        const window = normalizeUsageWindow(
            { value: 1.4, reset: 1_780_000_000 },
            { percentPath: 'value', percentScale: 'ratio', resetPath: 'reset', resetUnit: 'seconds' }
        )
        expect(window).toEqual({ usedPercent: 100, resetsAt: 1_780_000_000_000 })
        expect(normalizeUsageWindow(
            { value: 0.4, reset: 1_780_000_000_000 },
            { percentPath: 'value', percentScale: 'ratio', resetPath: 'reset', resetUnit: 'iso' }
        )?.resetsAt).toBe(1_780_000_000_000)
    })

    it('does not coerce blank or non-scalar quota values to numbers', () => {
        const spec = { percentPath: 'value', resetUnit: 'iso' as const }
        expect(normalizeUsageWindow({ value: '  ' }, spec)).toBeNull()
        expect(normalizeUsageWindow({ value: [] }, spec)).toBeNull()
    })

    it('honors explicit units for numeric epoch strings', () => {
        expect(parseResetTimestamp('1780000000', 'seconds')).toBe(1_780_000_000_000)
        expect(parseResetTimestamp('1780000000000', 'milliseconds')).toBe(1_780_000_000_000)
    })

    it('normalizes ZenMux, Zhipu, and MiniMax reviewed adapters', async () => {
        const run = async (adapter: UsageQueryTemplate['adapter'], body: unknown) => {
            const template = UsageQueryTemplateSchema.parse({
                ...DEFAULT_USAGE_QUERY_TEMPLATE,
                id: `adapter-${adapter}`,
                adapter,
                request: { ...DEFAULT_USAGE_QUERY_TEMPLATE.request, url: '{{baseOrigin}}/quota' },
                fiveHour: {},
                sevenDay: {}
            })
            return await executeUsageQueryTemplate('claude', template, credentials, {
                fetchImpl: async () => response(body)
            })
        }

        const zenmux = await run('zenmux-subscription', {
            data: {
                quota_5_hour: { usage_percentage: 0.25, resets_at: '2026-09-10T00:00:00Z' },
                quota_7_day: { usage_percentage: 0.4, resets_at: '2026-09-11T00:00:00Z' }
            }
        })
        expect(zenmux.fiveHour?.usedPercent).toBe(25)
        expect(zenmux.sevenDay?.usedPercent).toBe(40)

        const zhipu = await run('zhipu-coding', {
            data: { limits: [
                { type: 'TOKENS_LIMIT', unit: 6, percentage: 60, nextResetTime: 1_780_100_000_000 },
                { type: 'TOKENS_LIMIT', unit: 3, percentage: 20, nextResetTime: 1_780_050_000_000 }
            ] }
        })
        expect(zhipu.fiveHour?.usedPercent).toBe(20)
        expect(zhipu.sevenDay?.usedPercent).toBe(60)

        const minimax = await run('minimax-coding', {
            model_remains: [{
                model_name: 'general',
                current_interval_remaining_percent: 75,
                end_time: 1_780_050_000_000,
                current_weekly_status: 1,
                current_weekly_remaining_percent: 50,
                weekly_end_time: 1_780_100_000_000
            }]
        })
        expect(minimax.fiveHour?.usedPercent).toBe(25)
        expect(minimax.sevenDay?.usedPercent).toBe(50)
        expect(minimax).not.toHaveProperty('unlimitedWindows')
    })

    describe('Zhipu Coding (zhipu-coding)', () => {
        const zhipuTemplate = UsageQueryTemplateSchema.parse({
            ...DEFAULT_USAGE_QUERY_TEMPLATE,
            id: 'adapter-zhipu-coding',
            adapter: 'zhipu-coding',
            request: { ...DEFAULT_USAGE_QUERY_TEMPLATE.request, url: '{{baseOrigin}}/quota' },
            fiveHour: {},
            sevenDay: {}
        })
        const runZhipu = (body: unknown) =>
            executeUsageQueryTemplate('pi', zhipuTemplate, credentials, {
                fetchImpl: async () => response(body)
            })
        const limits = (...items: Record<string, unknown>[]) => ({ data: { limits: items } })
        const window3 = { type: 'TOKENS_LIMIT', unit: 3, percentage: 20, nextResetTime: 1_780_050_000_000 }
        const window6 = { type: 'CREDIT_LIMIT', unit: 6, percentage: 60, nextResetTime: 1_780_100_000_000 }

        it('reports both normal windows with boundaries and reset times', async () => {
            const normal = await runZhipu(limits(window6, window3))
            expect(normal).toMatchObject({
                status: 'success',
                fiveHour: { usedPercent: 20, resetsAt: 1_780_050_000_000 },
                sevenDay: { usedPercent: 60, resetsAt: 1_780_100_000_000 }
            })

            const boundaries = await runZhipu(limits(
                { ...window3, percentage: 0 },
                { ...window6, percentage: 100 }
            ))
            expect(boundaries.fiveHour).toEqual({ usedPercent: 0, resetsAt: 1_780_050_000_000 })
            expect(boundaries.sevenDay).toEqual({ usedPercent: 100, resetsAt: 1_780_100_000_000 })
        })

        it('fails when a required window is missing (5h, 7d, or both)', async () => {
            for (const body of [
                limits(window6),
                limits(window3),
                limits(),
                { data: {} },
                {},
                // Non-window entries only.
                limits({ type: 'OTHER', unit: 3, percentage: 20, nextResetTime: 1_780_050_000_000 })
            ]) {
                await expect(runZhipu(body)).rejects.toThrow('missing a required Zhipu quota window')
            }
        })

        it('fails on invalid percentages without repairing them', async () => {
            for (const percentage of ['NaN', 'Infinity', -1, '-5', 150, '150%', 'abc', '', null, {}, []]) {
                const body = limits(
                    { ...window3, percentage },
                    { ...window6, percentage }
                )
                await expect(runZhipu(body)).rejects.toThrow('missing a required Zhipu quota window')
            }
            // One invalid window must not degrade into a partial success.
            await expect(runZhipu(limits({ ...window3, percentage: 120 }, window6)))
                .rejects.toThrow('missing a required Zhipu quota window')
        })

        it('does not mask invalid or conflicting duplicate windows', async () => {
            for (const duplicate of [{ ...window3, percentage: -1 }, { ...window6, percentage: 90 }]) {
                await expect(runZhipu(limits(duplicate, window3, window6))).rejects.toThrow()
                await expect(runZhipu(limits(window3, window6, duplicate))).rejects.toThrow()
            }
        })

        it('never fills a missing required window from an unmatched unit', async () => {
            await expect(runZhipu(limits(
                { ...window3, unit: 4 },
                { ...window6, unit: 9 }
            ))).rejects.toThrow('missing a required Zhipu quota window')

            await expect(runZhipu(limits(
                { ...window3, unit: 'unknown' },
                window6
            ))).rejects.toThrow('missing a required Zhipu quota window')
        })

        it('rejects array or hex-encoded unit and percentage values', async () => {
            // Number([3]) === 3 and Number('0x3') === 3 must not match unit 3.
            await expect(runZhipu(limits(
                { ...window3, unit: [3] },
                { ...window6, unit: [6] }
            ))).rejects.toThrow('missing a required Zhipu quota window')

            await expect(runZhipu(limits(
                { ...window3, unit: '0x3' },
                { ...window6, unit: '0x6' }
            ))).rejects.toThrow('missing a required Zhipu quota window')

            // Number('0x14') === 20 must not be accepted as percentage 20.
            await expect(runZhipu(limits(
                { ...window3, percentage: '0x14' },
                { ...window6, percentage: '0x3c' }
            ))).rejects.toThrow('missing a required Zhipu quota window')
        })

        it('accepts normal decimal strings for unit and percentage', async () => {
            await expect(runZhipu(limits(
                { ...window3, unit: '3', percentage: '20' },
                { ...window6, unit: '6', percentage: '60' }
            ))).resolves.toMatchObject({
                status: 'success',
                fiveHour: { usedPercent: 20 },
                sevenDay: { usedPercent: 60 }
            })
        })
    })

    describe('MiniMax CN M Plan (minimax-m-plan)', () => {
        const mPlan = DEFAULT_USAGE_QUERY_TEMPLATES.find((item) => item.id === 'minimax-m-plan')!
        const general = (overrides: Record<string, unknown> = {}) => ({
            model_name: 'general',
            current_interval_used_percent: '8%',
            current_interval_status: 1,
            end_time: 1_796_731_215_319,
            current_weekly_used_percent: '19%',
            current_weekly_status: 1,
            weekly_end_time: 1_797_274_352_477,
            ...overrides
        })
        const run = (body: unknown, fetchChecks?: (url: string, init: Parameters<UsageQueryFetch>[1]) => void) =>
            executeUsageQueryTemplate('kimi', mPlan, { ...credentials, baseUrl: 'https://api.minimax.cn' }, {
                fetchImpl: async (url, init) => {
                    fetchChecks?.(url, init)
                    return response(body)
                },
                now: 123
            })

        it('requests the token_plan endpoint with the Bearer key and parses the official sample', async () => {
            const result = await run(
                { base_resp: { status_code: 0 }, model_remains: [general()] },
                (url, init) => {
                    expect(url).toBe('https://api.minimax.cn/backend/account/token_plan/remains_percent')
                    expect(init.method).toBe('GET')
                    expect(init.headers.Authorization).toBe('Bearer secret-value')
                    expect(init.redirect).toBe('error')
                }
            )
            expect(result).toEqual({
                agent: 'kimi',
                templateId: 'minimax-m-plan',
                status: 'success',
                fiveHour: { usedPercent: 8, resetsAt: 1_796_731_215_319 },
                sevenDay: { usedPercent: 19, resetsAt: 1_797_274_352_477 },
                queriedAt: 123,
                stale: false
            })
        })

        it('reports exhausted windows (status 2) with their used percent', async () => {
            // status 2 wins over a conflicting 8% and over a missing weekly percent.
            const { current_weekly_used_percent: _ignored, ...withoutWeeklyPercent } = general()
            const result = await run({
                base_resp: { status_code: 0 },
                model_remains: [{
                    ...withoutWeeklyPercent,
                    current_interval_used_percent: '8%',
                    current_interval_status: 2,
                    current_weekly_status: 2
                }]
            })
            expect(result.fiveHour?.usedPercent).toBe(100)
            expect(result.sevenDay?.usedPercent).toBe(100)
            expect(result).not.toHaveProperty('unlimitedWindows')
        })

        it('rejects hex percentages and keeps decimals like 99.8% unrounded', async () => {
            await expect(run({
                base_resp: { status_code: 0 },
                model_remains: [general({ current_interval_used_percent: '0x1f%', current_weekly_used_percent: '0x64%' })]
            })).rejects.toThrow('no configured quota windows')

            const decimal = await run({
                base_resp: { status_code: 0 },
                model_remains: [general({ current_interval_used_percent: '99.8%', current_weekly_used_percent: '0x1f%' })]
            })
            expect(decimal.fiveHour).toEqual({ usedPercent: 99.8, resetsAt: 1_796_731_215_319 })
            expect(decimal.sevenDay).toBeNull()
            expect(decimal).not.toHaveProperty('unlimitedWindows')
        })

        it('distinguishes unlimited (status 3) from unknown via unlimitedWindows', async () => {
            const weeklyUnlimited = await run({
                base_resp: { status_code: 0 }, model_remains: [general({ current_weekly_status: 3, current_weekly_used_percent: 0 })] })
            expect(weeklyUnlimited.fiveHour?.usedPercent).toBe(8)
            expect(weeklyUnlimited.sevenDay).toBeNull()
            expect(weeklyUnlimited.unlimitedWindows).toEqual(['sevenDay'])

            const bothUnlimited = await run({
                base_resp: { status_code: 0 },
                model_remains: [general({ current_interval_status: 3, current_weekly_status: 3 })]
            })
            expect(bothUnlimited).toMatchObject({
                status: 'success', fiveHour: null, sevenDay: null, unlimitedWindows: ['fiveHour', 'sevenDay']
            })
        })

        it('fails when every window is unknown rather than reporting success', async () => {
            const unknown = [
                { base_resp: { status_code: 0 } },
                { base_resp: { status_code: 0 }, model_remains: [] },
                { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'other', current_interval_used_percent: '8%', current_interval_status: 1 }] },
                { base_resp: { status_code: 0 }, model_remains: [general({ current_interval_status: 0, current_weekly_status: 0 })] },
                // Missing status/percent fields.
                { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general', current_interval_status: 1, end_time: 1_796_731_215_319 }] },
                { base_resp: { status_code: 0 }, model_remains: [general({ current_interval_used_percent: 'abc', current_weekly_used_percent: 120 })] },
                { base_resp: { status_code: 0 }, model_remains: [general({ current_interval_used_percent: -1, current_weekly_used_percent: null })] },
                { base_resp: { status_code: 0 }, model_remains: [general({ current_interval_used_percent: {}, current_weekly_used_percent: '' })] }
            ]
            for (const body of unknown) {
                await expect(run(body)).rejects.toThrow('no configured quota windows')
            }
        })

        it('never turns an invalid window into an available value', async () => {
            const result = await run({
                base_resp: { status_code: 0 }, model_remains: [general({ current_weekly_status: 4, current_weekly_used_percent: '150%' })] })
            expect(result.fiveHour?.usedPercent).toBe(8)
            expect(result.sevenDay).toBeNull()
            expect(result).not.toHaveProperty('unlimitedWindows')
        })

        it('rejects non-zero, missing and malformed business status codes', async () => {
            for (const body of [
                { base_resp: { status_code: 1004 }, model_remains: [general()] },
                { base_resp: {}, model_remains: [general()] },
                { model_remains: [general()] }
            ]) {
                await expect(run(body)).rejects.toThrow('unexpected business status')
            }
        })

        it('does not fall back to the legacy remaining-percent shape', async () => {
            const legacyShape = {
                base_resp: { status_code: 0 },
                model_remains: [{
                    model_name: 'general',
                    current_interval_remaining_percent: 92,
                    end_time: 1_796_731_215_319,
                    current_weekly_status: 1,
                    current_weekly_remaining_percent: 50,
                    weekly_end_time: 1_797_274_352_477
                }]
            }
            await expect(run(legacyShape)).rejects.toThrow('no configured quota windows')
        })

        it('keeps the legacy minimax-coding adapter on remaining percentages (92 remaining = 8 used)', async () => {
            const legacy = DEFAULT_USAGE_QUERY_TEMPLATES.find((item) => item.id === 'minimax-coding-plan')!
            const runLegacy = (item: Record<string, unknown>, body: Record<string, unknown> = {}) =>
                executeUsageQueryTemplate('claude', legacy, credentials, {
                    fetchImpl: async (url, init) => {
                        expect(url).toBe('https://provider.example/v1/api/openplatform/coding_plan/remains')
                        expect(init.headers.Authorization).toBe('Bearer secret-value')
                        return response({ ...body, model_remains: [{ model_name: 'general', end_time: 1_796_731_215_319, weekly_end_time: 1_797_274_352_477, ...item }] })
                    }
                })

            const withWeekly = await runLegacy({ current_interval_remaining_percent: 92, current_weekly_remaining_percent: '81', current_weekly_status: 1 })
            expect(withWeekly.fiveHour).toEqual({ usedPercent: 8, resetsAt: 1_796_731_215_319 })
            expect(withWeekly.sevenDay).toEqual({ usedPercent: 19, resetsAt: 1_797_274_352_477 })

            await expect(runLegacy({ current_interval_remaining_percent: 92 }, { base_resp: { status_code: 1004 } })).rejects.toThrow('unexpected business status')
        })
    })

    it('rejects cross-origin URLs and API keys embedded in URLs', async () => {
        const crossOrigin = makeTemplate({ request: { ...DEFAULT_USAGE_QUERY_TEMPLATE.request, url: 'https://other.example/usage' } })
        await expect(executeUsageQueryTemplate('codex', crossOrigin, credentials, { fetchImpl: async () => response({}) }))
            .rejects.toThrow('configured base URL origin')

        const keyInUrl = makeTemplate({ request: { ...DEFAULT_USAGE_QUERY_TEMPLATE.request, url: '{{baseUrl}}/usage?key={{apiKey}}' } })
        await expect(executeUsageQueryTemplate('codex', keyInUrl, credentials, { fetchImpl: async () => response({}) }))
            .rejects.toThrow('API key cannot appear')

        const literalKeyInUrl = makeTemplate({ request: { ...DEFAULT_USAGE_QUERY_TEMPLATE.request, url: 'https://provider.example/usage?key=secret-value' } })
        await expect(executeUsageQueryTemplate('codex', literalKeyInUrl, credentials, { fetchImpl: async () => response({}) }))
            .rejects.toThrow('API key cannot appear')

        const embeddedCredentials = makeTemplate({ request: { ...DEFAULT_USAGE_QUERY_TEMPLATE.request, url: 'https://user:pass@provider.example/usage' } })
        await expect(executeUsageQueryTemplate('codex', embeddedCredentials, credentials, { fetchImpl: async () => response({}) }))
            .rejects.toThrow('embedded credentials')

        const redirectTemplate = DEFAULT_USAGE_QUERY_TEMPLATES.find((item) => item.id === 'kimi-coding-plan')!
        const redirected = executeUsageQueryTemplate('claude', redirectTemplate, credentials, {
            fetchImpl: async (_url, init) => {
                expect(init.redirect).toBe('error')
                return response({}, { ok: false, status: 302 })
            }
        })
        await expect(redirected).rejects.toThrow('HTTP 302')
    })

    it('rejects non-success and oversized responses without exposing the body', async () => {
        const template = makeTemplate()
        await expect(executeUsageQueryTemplate('claude', template, credentials, {
            fetchImpl: async () => response({ secret: 'must-not-be-returned' }, { ok: false, status: 401 })
        })).rejects.toThrow('HTTP 401')
        await expect(executeUsageQueryTemplate('claude', template, credentials, {
            fetchImpl: async () => response({}, { contentLength: String(3 * 1024 * 1024) })
        })).rejects.toThrow('too large')

        const encoder = new TextEncoder()
        const oversizedChunk = encoder.encode(JSON.stringify({ data: 'x'.repeat(USAGE_QUERY_MAX_RESPONSE_BYTES + 1) }))
        const streamTemplate = makeTemplate()
        await expect(executeUsageQueryTemplate('claude', streamTemplate, credentials, {
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: { get: () => null },
                body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(oversizedChunk); controller.close() } }) as unknown as { getReader(): ReadableStreamDefaultReader<Uint8Array> },
                text: async () => ''
            })
        })).rejects.toThrow('too large')
    })

    it('aborts unread responses when rejecting early', async () => {
        let errorSignal: AbortSignal | undefined
        await expect(executeUsageQueryTemplate('claude', makeTemplate(), credentials, {
            fetchImpl: async (_url, init) => {
                errorSignal = init.signal
                return response({}, { ok: false, status: 502 })
            }
        })).rejects.toThrow('HTTP 502')
        expect(errorSignal?.aborted).toBe(true)

        let oversizedSignal: AbortSignal | undefined
        await expect(executeUsageQueryTemplate('claude', makeTemplate(), credentials, {
            fetchImpl: async (_url, init) => {
                oversizedSignal = init.signal
                return response({}, { contentLength: String(USAGE_QUERY_MAX_RESPONSE_BYTES + 1) })
            }
        })).rejects.toThrow('too large')
        expect(oversizedSignal?.aborted).toBe(true)

        let networkSignal: AbortSignal | undefined
        await expect(executeUsageQueryTemplate('claude', makeTemplate(), credentials, {
            fetchImpl: async (_url, init) => {
                networkSignal = init.signal
                throw new Error('network unavailable')
            }
        })).rejects.toThrow('network unavailable')
        expect(networkSignal?.aborted).toBe(true)
    })

    it('aborts a request at the ten-second default timeout boundary', async () => {
        const template = makeTemplate()
        await expect(executeUsageQueryTemplate('claude', template, credentials, {
            timeoutMs: 5,
            fetchImpl: async (_url, init) => await new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(new Error('aborted by timeout')), { once: true })
            })
        })).rejects.toThrow('timed out')
    })
})
