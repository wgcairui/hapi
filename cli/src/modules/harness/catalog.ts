import { resolveCodexModelFamily } from '@hapi/protocol'
import { listCodexModels } from '../common/codexModels'
import { listPiModelsForMachine } from '../common/piModels'
import type { CodexModelSummary, PiModelSummary } from '@hapi/protocol/apiTypes'

export type HarnessExecutor = 'pi' | 'codex'

/** Role defaults. `latest:<family>` resolves against the live catalog; exact ids are pinned. */
export const HARNESS_ROLE_BINDINGS = {
    implement: 'pi/zai-coding-cn/glm-5.3-flash',
    review: 'codex/openai/latest:luna',
    plan: 'codex/openai/latest:astra'
} as const

export type HarnessRole = keyof typeof HARNESS_ROLE_BINDINGS

/** Safe whitelisted catalog row — no auth/plan internals, only supported capabilities. */
export type CatalogModel = {
    executor: HarnessExecutor
    provider: string
    id: string
    displayName: string
    contextWindow?: number
    reasoning?: boolean
    supportedReasoningEfforts?: string[]
    serviceTiers?: string[]
}

export type ResolvedBinding = {
    role: HarnessRole
    requested: string
    executor: HarnessExecutor
    provider: string
    id: string
}

function fromCodexModel(model: CodexModelSummary): CatalogModel {
    return {
        executor: 'codex',
        provider: 'openai',
        id: model.id,
        displayName: model.displayName,
        ...(model.supportedReasoningEfforts ? { supportedReasoningEfforts: model.supportedReasoningEfforts } : {}),
        ...(model.serviceTiers ? { serviceTiers: model.serviceTiers } : {})
    }
}

function fromPiModel(model: PiModelSummary): CatalogModel {
    return {
        executor: 'pi',
        provider: model.provider,
        id: model.modelId,
        displayName: model.name ?? model.modelId,
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {})
    }
}

/** Visible models across executors, restricted to whitelisted capability fields. */
export async function catalog(): Promise<CatalogModel[]> {
    const [pi, codex] = await Promise.all([listPiModelsForMachine(), listCodexModels()])
    const rows: CatalogModel[] = []
    if (pi.success && Array.isArray(pi.availableModels)) {
        rows.push(...pi.availableModels.map(fromPiModel))
    }
    rows.push(...codex.map(fromCodexModel))
    return rows
}

function parseBinding(binding: string): { executor: HarnessExecutor; provider: string; model: string } | null {
    const parts = binding.trim().split('/')
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null
    const [executor, provider, model] = parts
    if (executor !== 'pi' && executor !== 'codex') return null
    return { executor, provider: provider!, model: model! }
}

/**
 * Resolve the binding for a role: the role default, or an explicit override that
 * must exist in the catalog. Overrides never silently fall back to the default.
 */
export function resolveBinding(models: readonly CatalogModel[], role: HarnessRole, override?: string): ResolvedBinding {
    if (!Object.hasOwn(HARNESS_ROLE_BINDINGS, role)) throw new Error(`Unknown harness role: ${String(role)}`)
    const requested = override ?? HARNESS_ROLE_BINDINGS[role]
    const parsed = parseBinding(requested)
    if (!parsed) throw new Error(`Invalid binding string for role ${role}: ${requested}`)
    const { executor, provider, model } = parsed

    if (executor === 'codex' && model.startsWith('latest:')) {
        const family = models.filter((m) => m.executor === 'codex' && m.provider === provider)
        const resolved = resolveCodexModelFamily(model, family)
        if (!resolved) throw new Error(`Binding ${requested} for role ${role} has no matching model in the catalog`)
        return { role, requested, executor, provider, id: resolved.id }
    }

    const exact = models.find((m) => m.executor === executor && m.provider === provider && m.id === model)
    if (!exact) throw new Error(`Binding ${requested} for role ${role} has no matching model in the catalog`)
    return { role, requested, executor, provider, id: exact.id }
}
