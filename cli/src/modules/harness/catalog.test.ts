import { beforeEach, describe, expect, it, vi } from 'vitest'
import { catalog, HARNESS_ROLE_BINDINGS, resolveBinding } from './catalog'
import type { CatalogModel } from './catalog'
import type { CodexModelSummary, CodexModelsResponse, PiModelsResponse } from '@hapi/protocol/apiTypes'

const { listCodexModelsMock, listPiModelsForMachineMock } = vi.hoisted(() => ({
    listCodexModelsMock: vi.fn<() => Promise<CodexModelSummary[]>>(),
    listPiModelsForMachineMock: vi.fn<() => Promise<PiModelsResponse>>()
}))

vi.mock('../common/codexModels', () => ({ listCodexModels: listCodexModelsMock }))
vi.mock('../common/piModels', () => ({ listPiModelsForMachine: listPiModelsForMachineMock }))

function codexModels(models: Array<Record<string, unknown>>): CodexModelSummary[] {
    return models as CodexModelSummary[]
}

function piResponse(models: Array<Record<string, unknown>>): PiModelsResponse {
    return { success: true, availableModels: models as PiModelsResponse['availableModels'] }
}

beforeEach(() => {
    vi.clearAllMocks()
    listCodexModelsMock.mockResolvedValue(codexModels([
        { id: 'gpt-6.3-luna', displayName: 'gpt-6.3-luna', isDefault: true, supportedReasoningEfforts: ['low', 'high'] },
        { id: 'gpt-7-luna', displayName: 'gpt-7-luna', isDefault: false },
        { id: 'gpt-6.10-astra', displayName: 'gpt-6.10-astra', isDefault: false, serviceTiers: ['fast'] }
    ]))
    listPiModelsForMachineMock.mockResolvedValue(piResponse([
        { provider: 'zai-coding-cn', modelId: 'glm-5.3-flash', name: 'GLM 5.3 Flash', contextWindow: 200000, reasoning: true },
        { provider: 'zai-coding-cn', modelId: 'glm-4', contextWindow: 128000, reasoning: false }
    ]))
})

describe('catalog', () => {
    it('lists visible models from both executors with whitelisted fields only', async () => {
        const rows = await catalog()
        expect(rows).toEqual([
            { executor: 'pi', provider: 'zai-coding-cn', id: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash', contextWindow: 200000, reasoning: true },
            { executor: 'pi', provider: 'zai-coding-cn', id: 'glm-4', displayName: 'glm-4', contextWindow: 128000, reasoning: false },
            { executor: 'codex', provider: 'openai', id: 'gpt-6.3-luna', displayName: 'gpt-6.3-luna', supportedReasoningEfforts: ['low', 'high'] },
            { executor: 'codex', provider: 'openai', id: 'gpt-7-luna', displayName: 'gpt-7-luna' },
            { executor: 'codex', provider: 'openai', id: 'gpt-6.10-astra', displayName: 'gpt-6.10-astra', serviceTiers: ['fast'] }
        ])
        for (const row of rows) {
            expect(Object.keys(row).every((key) =>
                ['executor', 'provider', 'id', 'displayName', 'contextWindow', 'reasoning', 'supportedReasoningEfforts', 'serviceTiers'].includes(key)
            )).toBe(true)
        }
    })

    it('skips pi rows when the probe reports failure', async () => {
        listPiModelsForMachineMock.mockResolvedValue({ success: false, error: 'no pi' })
        const rows = await catalog()
        expect(rows.every((row) => row.executor === 'codex')).toBe(true)
    })

    it('propagates probe errors', async () => {
        listCodexModelsMock.mockRejectedValue(new Error('codex down'))
        await expect(catalog()).rejects.toThrow('codex down')
    })
})

describe('resolveBinding role defaults', () => {
    const models: CatalogModel[] = [
        { executor: 'pi', provider: 'zai-coding-cn', id: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash' },
        { executor: 'codex', provider: 'openai', id: 'gpt-7-luna', displayName: 'gpt-7-luna' },
        { executor: 'codex', provider: 'openai', id: 'gpt-6.10-astra', displayName: 'gpt-6.10-astra' }
    ]

    it('binds implement to the exact pinned pi model', () => {
        expect(resolveBinding(models, 'implement')).toEqual({
            role: 'implement', requested: HARNESS_ROLE_BINDINGS.implement, executor: 'pi', provider: 'zai-coding-cn', id: 'glm-5.3-flash'
        })
    })

    it('binds review to the newest luna snapshot', () => {
        expect(resolveBinding(models, 'review')).toMatchObject({ role: 'review', executor: 'codex', id: 'gpt-7-luna' })
    })

    it('binds plan to the newest astra snapshot', () => {
        expect(resolveBinding(models, 'plan')).toMatchObject({ role: 'plan', executor: 'codex', id: 'gpt-6.10-astra' })
    })

    it('rejects an unknown role', () => {
        // @ts-expect-error invalid role
        expect(() => resolveBinding(models, 'deploy')).toThrow(/Unknown harness role/)
    })
})

describe('resolveBinding latest resolution', () => {
    const models: CatalogModel[] = [
        { executor: 'codex', provider: 'openai', id: 'gpt-6.3-luna', displayName: 'gpt-6.3-luna' },
        { executor: 'codex', provider: 'openai', id: 'gpt-7-luna', displayName: 'gpt-7-luna' }
    ]

    it('latest: follows catalog updates to the newest version', () => {
        expect(resolveBinding(models, 'review').id).toBe('gpt-7-luna')
    })

    it('rejects stale families removed from the catalog', () => {
        const withoutLuna: CatalogModel[] = [
            { executor: 'codex', provider: 'openai', id: 'gpt-6.10-astra', displayName: 'gpt-6.10-astra' }
        ]
        expect(() => resolveBinding(withoutLuna, 'review')).toThrow(/no matching model/)
    })
})

describe('resolveBinding overrides', () => {
    const models: CatalogModel[] = [
        { executor: 'pi', provider: 'zai-coding-cn', id: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash' },
        { executor: 'codex', provider: 'openai', id: 'gpt-6.3-luna', displayName: 'gpt-6.3-luna' }
    ]

    it('resolves a valid pinned override for the role executor', () => {
        expect(resolveBinding(models, 'review', 'codex/openai/gpt-6.3-luna').id).toBe('gpt-6.3-luna')
    })

    it('rejects an override whose model is missing without falling back to the default', () => {
        expect(() => resolveBinding(models, 'implement', 'pi/zai-coding-cn/glm-4')).toThrow(/no matching model/)
    })

    it('rejects an override with an unknown executor', () => {
        expect(() => resolveBinding(models, 'review', 'claude/anthropic/claude-4')).toThrow(/Invalid binding string/)
    })

    it('rejects malformed override strings', () => {
        expect(() => resolveBinding(models, 'review', 'codex/openai')).toThrow(/Invalid binding string/)
        expect(() => resolveBinding(models, 'review', 'codex//gpt-6.3-luna')).toThrow(/Invalid binding string/)
    })

    it('rejects a latest: selector used on the pi executor', () => {
        expect(() => resolveBinding(models, 'implement', 'pi/zai-coding-cn/latest:luna')).toThrow(/no matching model/)
    })

    it('rejects a valid override for a role whose executor differs', () => {
        expect(() => resolveBinding(models, 'review', 'codex/anthropic/claude-4')).toThrow(/no matching model/)
    })
})
