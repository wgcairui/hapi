import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { ApprovalNotGranted, dispatch } from './dispatch'
import { Ledger } from './ledger'
import { autoApprove, parsePhone } from './phonePolicy'
import { phoneInvoke } from './phoneInvoke'
import { invoke } from './runner'
import { checkedFile } from './verify'
import type { openPhone } from './phone'

type Channel = NonNullable<ReturnType<typeof openPhone>>
const nonce = () => randomBytes(4).toString('hex')

export async function processPhone(home: string, channel: Channel) {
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
        const deadline = Date.now() + 300_000
        while (current().state === state && Date.now() < deadline) await Bun.sleep(350)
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
                catch { throw new ApprovalNotGranted('Decision missing') }
                move('approved','running',detail + ' · 执行中')
            }
            return true
        }
        await dispatch(home,session,{id,text:cmd.question},directory,
            (base,args,input) => args[0] === 'run'
                ? phoneInvoke(base,directory,args,input!,authorize) : invoke(base,args,input,directory),
            {source,head}, value => { task = value })
        const ledger = new Ledger(join(home,'dispatch.sqlite'))
        try {
            const result = (key: string) => JSON.parse(ledger.getStep(task,key)?.result ?? 'null')
            const checks = result('check-3')
            if (!result('verified') || checks?.passed !== true) throw new Error('Not verified')
            const changes = () => checkedFile(result('regression').cwd,head,source.replace(/\.ts$/,'.test.ts')).diff +
                checkedFile(result('implement').cwd,head,source).diff
            const diff = changes()
            const review = result('review').reply.slice(0,500)
            const count = checks.evidence.match(/\d+ pass/)?.[0]
            move('running','review',summary + '\n测试通过 ' + count + ' · 独立审查 ' + review +
                '\n' + diff.slice(0,4500) + (diff.length > 4500 ? '\n（差异已截断）' : ''),nonce())
            await wait('review','accepting')
            if (changes() !== diff || !ledger.complete(task)) throw new Error('Acceptance failed')
            move('accepting','completed',summary + '\n已验收，改动保留在隔离工作树，未提交。')
        } finally { ledger.close() }
    } catch (error) {
        const row = store.current(session)
        if (row?.id !== id || row.state === 'denied') return
        const reason = error instanceof Error ? error.message : ''
        store.move(id,row.state,'failed',reason.startsWith('Waiting for') ? '额度暂不可用，任务已停止' :
            reason === 'Decision missing' ? '审批超时，已停止' : '验证或执行中断，未验收。请核查后再派单。',Date.now())
    }
}

function parsePhoneFromPayload(payload: string) {
    const {project, module, question} = JSON.parse(payload)
    const cmd = parsePhone('派单 ' + project + ' ' + module + ' ' + question)
    if (cmd.kind !== 'create') throw new Error('Invalid task')
    return cmd
}
