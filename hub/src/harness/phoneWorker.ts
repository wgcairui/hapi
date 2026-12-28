import { taskCost, type TaskCostReport } from './cost'
import { parseReview } from './verified'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { ApprovalNotGranted, dispatch } from './dispatch'
import { Ledger } from './ledger'
import { autoApprove, parsePhone } from './phonePolicy'
import { phoneInvoke } from './phoneInvoke'
import { invoke } from './runner'
import { checkedFile, verificationDigest } from './verify'
import type { openPhone } from './phone'

type Channel = NonNullable<ReturnType<typeof openPhone>>
const nonce = () => randomBytes(4).toString('hex')
const APPROVAL_RETRY_LIMIT = 1
const ACCEPT_RECODE_LIMIT = 1

export interface ProcessPhoneOptions {
    /** 总等待上限只用于测试注入；生产默认五分钟，与决策码 TTL 对齐。 */
    decisionTimeoutMs?: number
}

export async function processPhone(home: string, channel: Channel, options?: ProcessPhoneOptions) {
    const decisionMs = Math.max(50, options?.decisionTimeoutMs ?? 300_000)
    const { config, store } = channel
    const { session } = config
    const job = store.claim(Date.now())
    if (!job) return
    const { id } = job
    let task = ''
    let summary = ''
    function current() {
        const row = store.current(session)
        if (row?.id !== id) throw new Error('Task changed')
        return row
    }
    function move(from: string, to: string, detail: string, code?: string) {
        if (!store.move(id, from, to, detail, Date.now(), code)) throw new Error('State changed')
    }
    async function wait(state: string, target: string) {
        const deadline = Date.now() + decisionMs
        while (current().state === state && Date.now() < deadline) await Bun.sleep(Math.min(350, decisionMs / 4))
        if (current().state !== target) throw new Error('Decision missing')
    }
    try {
        const cmd = parsePhoneFromPayload(job.payload)
        const project = config.projects.find(p => p.project === cmd.project && p.module === cmd.module)
        if (!project || job.session !== session || realpathSync(project.directory) !== project.directory) throw new Error('Unknown project')
        const { directory, source, trusted } = project
        const head = execFileSync('/usr/bin/git', ['rev-parse','HEAD'], { cwd: directory, encoding: 'utf8' }).trim()
        const label = cmd.project + '/' + cmd.module + ' @ ' + head.slice(0,8)
        summary = label + ' · ' + cmd.question.slice(0,120)
        move('running','running',summary)
        async function authorize(role: string, binding: string, prompt: string) {
            const model = binding.split('/').at(-1)
            const action = role === 'implement' ? (prompt.split('\n')[1]?.startsWith('测试先行。只改 ') ? '编写测试 ' + source.replace(/\.ts$/,'.test.ts') : '修复 ' + source) : '只读 ' + role
            const detail = label + ' · ' + model + ' · ' + action
            if (autoApprove(trusted, role, binding)) {
                summary += '\n自动批准只读 ' + model
                move('running','running',summary)
            } else {
                move('running','waiting',detail + '\n' + (role === 'implement' ? '允许在隔离副本中读写，无 shell、无提交。' : '只读，无提交。') +
                    '\n任务摘要：' + cmd.question.slice(0,180),nonce())
                try { await wait('waiting','approved') }
                catch {
                    const state = store.current(session)?.state
                    throw new ApprovalNotGranted(state === 'denied' ? 'Denied' : 'Decision missing')
                }
                move('approved','running',detail + ' · 执行中')
            }
            return true
        }
        async function decide(reason: string) {
            move('running','waiting','决策请求 · ' + label + '\n' + reason + '\n选择后续实施模型并补充说明。继续不授予任何写权限。',nonce())
            await wait('waiting','approved')
            const choice = JSON.parse(current().detail)
            move('approved','running','已收到决策，重新核对额度和工作区。')
            return choice
        }
        const runDispatch = () => dispatch(home,session,{id,text:cmd.question},directory,
            (base,args,input) => args[0] === 'run'
                ? phoneInvoke(base,directory,args,input!,authorize) : invoke(base,args,input,directory),
            {source,head}, value => { task = value }, decide)
        // 审批超时（Decision missing）时 ApprovalNotGranted 已释放该次尝试，
        // 已接受的步骤在台账里复用；重新调用 dispatch 对同一任务自动重申请一次新码。
        // 用户拒绝（Denied）不重试。
        for (let attempt = 0; ; attempt++) {
            try {
                await runDispatch()
                break
            } catch (error) {
                if (attempt >= APPROVAL_RETRY_LIMIT || !(error instanceof ApprovalNotGranted) || error.message !== 'Decision missing') throw error
                move('waiting','running','审批已过期，重新申请授权。')
            }
        }
        const ledger = new Ledger(join(home,'dispatch.sqlite'))
        try {
            const result = (key: string) => JSON.parse(ledger.getStep(task,key)?.result ?? 'null')
            // verified 结果可选提供 implementKey/checkKey/reviewKey 指向返工后的最终步骤；
            // 缺省沿用固定键。验收差异始终取这些最终步骤的真实工作树。
            const meta = result('verified') as {
                check?: unknown, reviewer?: unknown,
                testKey?: unknown, implementKey?: unknown, checkKey?: unknown, reviewKey?: unknown
            } | null
            const stepKey = (value: unknown, fallback: string) => typeof value === 'string' && value ? value : fallback
            const implementKey = stepKey(meta?.implementKey,'implement')
            const checkKey = stepKey(meta?.checkKey,'check-3')
            const reviewKey = stepKey(meta?.reviewKey,'review')
            const checks = result(checkKey)
            if (!meta || checks?.passed !== true) throw new Error('Not verified')
            const changes = () => {
                const tests = checkedFile(result(stepKey(meta.testKey,'regression')).cwd,head,source.replace(/\.ts$/,'.test.ts'))
                const code = checkedFile(result(implementKey).cwd,head,source)
                if (checks.digest !== verificationDigest(tests.text,code.text)) throw new Error('Verification inputs changed')
                return tests.diff + code.diff
            }
            const diff = changes()
            const verdict = parseReview(result(reviewKey).reply)
            if (verdict.kind !== 'approve') throw new Error('Independent review requires operator')
            const review = '通过 ' + verdict.reason.slice(0,500)
            const cost: TaskCostReport = JSON.parse(taskCost(ledger.db,task))
            const usage = '\n已确认调用 ' + cost.confirmedCalls + ' 次 · ' + Math.round((cost.elapsedMs ?? 0)/1000) + ' 秒（含等待）' +
                '\n' + Object.entries(cost.callsByModel).map(([m,n]) => m + ' × ' + n).join(' · ') +
                '\n派单前观测余量（非计费）' + cost.quotaObservations.map(q => q.pool + ' ' + q.firstPercent + '%→' + q.lastPercent + '%').join(' · ')
            const count = checks.evidence.match(/\d+ pass/)?.[0]
            move('running','review',summary + '\n测试通过 ' + count + ' · 独立审查 ' + review + usage +
                '\n' + diff.slice(0,4500) + (diff.length > 4500 ? '\n（差异已截断）' : ''),nonce())
            // 验收超时换新码一次；再次超时按验收超时失败，用户拒绝不存在于验收阶段。
            for (let recode = 0; ; recode++) {
                try {
                    await wait('review','accepting')
                    break
                } catch (error) {
                    const timeout = error instanceof Error && error.message === 'Decision missing'
                    if (!timeout || recode >= ACCEPT_RECODE_LIMIT) {
                        if (timeout) throw new Error('Acceptance decision missing')
                        throw error
                    }
                    move('review','review',current().detail + '\n验收码已过期或未响应，已换新码，请重新验收。',nonce())
                }
            }
            if (changes() !== diff || !ledger.complete(task)) throw new Error('Acceptance failed')
            move('accepting','completed',summary + usage + '\n已验收，改动保留在隔离工作树，未提交。')
        } finally { ledger.close() }
    } catch (error) {
        const row = store.current(session)
        if (row?.id !== id || row.state === 'denied') return
        const reason = error instanceof Error ? error.message : ''
        const detail = reason === 'Waiting for fresh quota' ? '额度查询重试后仍缺少有效快照，请检查连接。' :
            reason.startsWith('Waiting for') ? '额度暂不可用，任务已停止' :
            reason === 'Retry exhausted' ? '同一步骤再次阻塞，已停止。请核查后重新派单。' :
            reason.startsWith('Malformed ') ? '模型回执格式错误，无法确认结果。' :
            reason === 'Decision missing' ? '审批超时，重试后仍未获得审批，任务已停止' :
            reason === 'Denied' ? '审批被拒绝，任务已停止' :
            reason === 'Acceptance decision missing' ? '验收超时，已换新码仍未验收，任务已停止' :
            reason === 'Acceptance failed' ? '验收失败：最终改动与审查时不一致或任务未完成，请核查后再派单' :
            reason === 'Review worktree manually' ? '改动越出批准范围或工作树已改变，需人工核查。' :
            reason === 'Unconfirmed execution. Inspect receipts before retrying' ? '执行结果未确认，请核查执行记录，禁止直接重试。' :
            reason === 'Existing tests changed' ? '原测试被改动，已停止。只允许追加回归测试。' :
            reason === 'No reproducible regression' ? '回归测试未复现问题，未修改实现。' :
            reason === 'Independent review requires operator' ? '独立审查未通过，需要人工核查。' :
            reason === 'Verification inputs changed' ? '测试或实现内容已变化，原验证失效。' :
            reason === 'Attempt limit; operator decision required' ? '修复后测试未通过，需要人工核查。' :
            reason === 'Model discovery failed' ? '模型列表查询失败，请检查连接。' :
            reason === 'Not verified' ? '验证结果不完整，未验收。请核查后再派单' :
            '验证或执行中断，未验收。请核查后再派单。'
        store.move(id,row.state,'failed',detail,Date.now())
    }
}

function parsePhoneFromPayload(payload: string) {
    const {project, module, question} = JSON.parse(payload)
    const cmd = parsePhone('派单 ' + project + ' ' + module + ' ' + question)
    if (cmd.kind !== 'create') throw new Error('Invalid task')
    return cmd
}
