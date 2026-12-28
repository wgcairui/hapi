import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { resolveCodexModelFamily } from '@hapi/protocol'
import { Budget, refreshBudget } from './budget'
import { Ledger } from './ledger'
import { Router, type Candidate } from './router'
import { Escalation } from './escalation'
import { verifiedTask } from './verified'
import { intake, invoke, samples } from './runner'

const rawModels = z.array(z.object({ executor: z.string(), provider: z.string(), id: z.string(), displayName: z.string() }))
const receipt = z.object({ effective: z.string(), reply: z.string().min(1), head: z.string(), cwd: z.string().optional() })
const flash = 'glm-5.3-flash'

export function candidates(raw: unknown): Candidate[] {
    const models = rawModels.parse(raw)
    const native = models.filter(m => m.executor === 'codex' && m.provider === 'openai')
    const result: Candidate[] = []
    if (models.some(m => m.executor === 'pi' && m.provider === 'zai-coding-cn' && m.id === flash)) {
        result.push({ id: flash, priority: 0, pool: 'pi', authorized: true, roles: ['inspect', 'implement'] })
    }
    for (const [family, roles] of [['luna', ['inspect', 'review']], ['astra', ['plan']]] as const) {
        const match = resolveCodexModelFamily('latest:' + family, native)
        if (match) result.push({ id: match.id, pool: 'codex', authorized: true, roles: [...roles] })
    }
    return result
}

export function needsPlan(task: string, assessment: string) {
    return /额度|权限|凭证|支付|迁移|安全|quota|auth|payment|migration/i.test(task) || /^ESCALATE\b/i.test(assessment.trim())
}

export function developmentText(text: string) {
    return text.replace(/交给调度器处理，本会话只回复已登记，不调用工具。?$/, '').trim()
}

function git(cwd: string, ...args: string[]) {
    return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    }).trim()
}

const home = join(homedir(), '.hapi-personal')

// Retry only reads. The final response (including exhausted quota) is authoritative.
async function queryWithBackoff<T>(load: () => T, valid: (value: T) => boolean): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            const value = load()
            if (attempt === 3 || valid(value)) return value
        } catch (error) {
            if (attempt === 3) throw error
        }
        await Bun.sleep(150 * 2 ** attempt)
    }
}

// One authenticated message is one task. The local operator selects the repository
// and approves each pinned command using the existing #10 terminal challenge.
async function main(session: string, marker: string) {
    if (!session || !marker || !process.stdin.isTTY) throw new Error('Expected SESSION MARKER in a terminal')
    process.umask(0o077)
    if (session === 'accept' || session === 'cancel' || session === 'confirm-not-run') {
        const ledger = new Ledger(join(home, 'dispatch.sqlite'))
        try {
            const changed = session === 'confirm-not-run' ? ledger.confirmNotRun(marker) :
                session === 'cancel' ? ledger.cancelTask(marker) : ledger.complete(marker)
            if (!changed) throw new Error('Task not eligible')
            const file = join(home, 'dispatch-status.json')
            if (session !== 'confirm-not-run' && existsSync(file)) {
                try {
                    const status = JSON.parse(readFileSync(file, 'utf8'))
                    if (status.task === marker) {
                        status.state = session === 'accept' ? 'completed' : 'cancelled'
                        status.time = Date.now()
                        writeFileSync(file + '.decision', JSON.stringify(status), { mode: 0o600 })
                        renameSync(file + '.decision', file)
                    }
                } catch {
                    console.warn('Ledger updated but resident status unavailable')
                }
            }
            console.log(session, marker)
        } finally {
            ledger.close()
        }
        return
    }
    const message = await intake(home, session, marker)
    await dispatch(home, session, message, process.cwd(), invoke)
}

export class ApprovalNotGranted extends Error {}

export async function dispatch(home: string, session: string, message: { id: string, text: string },
    directory: string, invoke: (home: string, args: string[], input?: string) => unknown, verified?: { source: string, head: string },
    onTask?: (id: string, state: string) => void) {
    const budget = new Budget()
    const router = new Router()
    const root = realpathSync(directory)
    const head = git(root, 'rev-parse', 'HEAD')
    if (verified && head !== verified.head) throw new Error('Workspace changed')
    const ledger = new Ledger(join(home, 'dispatch.sqlite'))
    try {
        const task = ledger.createTask({ dedupKey: JSON.stringify([session, message.id]) })
        console.log(JSON.stringify({ task: task.id, status: task.status }))
        onTask?.(task.id, task.status)
        if (task.status !== 'running') return
        const scope = JSON.stringify({ root, head, text: message.text, verified })
        if (verified && ledger.getStep(task.id, 'operator-decision')) throw new Error('Pending operator decision')
        let models: Candidate[] | undefined
        let previous: string[] = []
        async function run(role: string, prompt: string, trigger = 'role', key = role) {
            if (realpathSync(root) !== root || git(root, 'rev-parse', 'HEAD') !== head) throw new Error('Workspace changed')
            const step = ledger.addStep(task.id, { key, deps: previous, payload: scope })
            if (step.payload !== scope) throw new Error('Task version or directory changed')
            previous = [key]
            if (step.status === 'accepted') return receipt.parse(JSON.parse(step.result!))
            if (!models) {
                const ready = (list: Candidate[]) => verified
                    ? ['implement','plan','review'].every(kind => list.some(m => m.roles.includes(kind)))
                    : list.length > 0
                models = await queryWithBackoff(() => candidates(invoke(home, ['models'])), ready).catch(() => [])
                if (!ready(models)) throw new Error('Model discovery failed')
            }
            const relevant = models.filter(m => m.roles.includes(role))
            let fresh = new Set<string>()
            await refreshBudget(budget, async () => {
                const windows = await queryWithBackoff(() => samples(invoke(home, ['quota'])),
                    list => relevant.every(m => list.some(w => w.pool === m.pool)))
                fresh = new Set(windows.map(w => w.pool))
                return windows
            }, false, true)
            const now = Date.now()
            const expert = role === 'plan'
            const choice = router.choose(role, models, now, pool => {
                const value = fresh.has(pool) ? budget.remaining(pool, now) : null
                return value === null ? null : value / 100
            }, expert)
            const decision = { role, trigger, ...choice, remainingPercent: Object.fromEntries(
                [...fresh].map(pool => [pool, budget.remaining(pool, now)])
            ) }
            console.log(JSON.stringify(decision))
            const target = choice.selected
            if (!target && !relevant.some(m => fresh.has(m.pool))) throw new Error('Waiting for fresh quota')
            if (!target) throw new Error('Waiting for an eligible subscription')
            const available = budget.remaining(target.pool, now)
            if (available === null) throw new Error('Waiting for fresh quota')
            const attempt = ledger.reserve(task.id, key, session, target.pool, JSON.stringify(decision), available, expert)
            const binding = (target.pool === 'pi' ? 'pi/zai-coding-cn/' : 'codex/openai/') + target.id
            const action = role === 'inspect' ? 'review' : role
            let result: z.infer<typeof receipt>
            try {
                const instruction = verified ? '如需业务决定或额外权限，请首行仅写 BUSINESS 或 PERMISSION 并说明阻塞，不得自行解决。\n' : ''
                result = receipt.parse(await invoke(home, ['run', action, head, binding], instruction + prompt))
            } catch (error) {
                if (error instanceof ApprovalNotGranted) {
                    ledger.db.transaction(() => {
                        ledger.noteStop(attempt.id, 'not-approved')
                        ledger.failAttempt(attempt.id)
                    }).immediate()
                    throw error
                }
                ledger.noteStop(attempt.id, 'executor-error-or-unconfirmed')
                throw new Error('Unconfirmed execution. Inspect receipts before retrying')
            }
            router.report(target, 'success', Date.now(), result.effective)
            if (result.effective !== target.id || result.head !== head) {
                ledger.noteStop(attempt.id, 'model-or-head-mismatch')
                throw new Error('Dispatch mismatch')
            }
            if (/^已登记[。.]?$/.test(result.reply.trim())) {
                ledger.noteStop(attempt.id, 'acknowledgement-only')
                throw new Error('Acknowledgement is not a result')
            }
            const blocker = result.reply.trim().split(/\r?\n/)[0]?.trim()
            if (verified && (blocker === 'BUSINESS' || blocker === 'PERMISSION')) {
                const kind = blocker === 'BUSINESS' ? 'business' : 'permission'
                ledger.db.transaction(() => {
                    new Escalation(ledger.db).observe({ task:task.id, attempt:attempt.id, check:key,
                        kind, diff:'', evidence:result.reply, question:developmentText(message.text) })
                    ledger.addStep(task.id, {key:'operator-decision', payload:JSON.stringify({kind, attempt:attempt.id})})
                    ledger.noteStop(attempt.id, kind)
                    ledger.failAttempt(attempt.id)
                }).immediate()
                throw new Error('Operator decision: ' + kind)
            }
            ledger.recordResult(attempt, key, JSON.stringify({ ...result, decision }))
            console.log(JSON.stringify({ role, effective: result.effective, cwd: result.cwd, reply: result.reply }))
            return result
        }
        const taskText = developmentText(message.text)
        if (verified) {
            return await verifiedTask(ledger, task.id, session, head, verified.source, taskText, run)
        }
        const inspection = await run('inspect', '只读分析以下开发任务，遇到风险或不确定时首词写 ESCALATE。最多 200 字。\n' + taskText)
        let guidance = inspection.reply
        if (needsPlan(taskText, guidance)) {
            const plan = await run('plan', '只根据以下任务与初审给出实现建议和测试要点，最多 250 字。\n' + taskText + '\n' + guidance,
                /^ESCALATE\b/i.test(guidance.trim()) ? 'inspection-escalation' : 'risk-policy')
            guidance = plan.reply
        }
        const implementation = await run('implement', '你是调度器的实施者。按任务修改代码和测试，仅使用 read/edit/write。禁止提交。\n' +
            taskText + '\n方案参考：' + guidance)
        if (!implementation.cwd) throw new Error('Missing worktree')
        if (git(implementation.cwd, 'rev-parse', 'HEAD') !== head ||
            git(implementation.cwd, 'ls-files', '--others', '--exclude-standard')) {
            throw new Error('Review new files or changed HEAD manually')
        }
        const diff = git(implementation.cwd, 'diff', '--no-ext-diff', '--no-textconv', 'HEAD')
        if (!diff || diff.length > 80000) throw new Error('Manual diff review required')
        await run('review', '独立审查以下任务及 tracked diff，列出风险和结论，不执行命令。\n' + taskText + '\n' + diff)
        console.log('Awaiting operator tests and acceptance')
    } finally {
        ledger.close()
    }
}

if (import.meta.main && process.argv[1]?.endsWith('/dispatch.ts')) main(process.argv[2]!, process.argv[3]!).catch(error => {
    console.error(error instanceof Error ? error.message.split('\n')[0] : 'Dispatch stopped')
    process.exitCode = 1
})
