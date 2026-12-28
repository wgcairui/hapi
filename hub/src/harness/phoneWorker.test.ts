import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPhone, receivePhone } from './phone'
import { processPhone } from './phoneWorker'

const HAPI_STUB = `#!/usr/bin/env bun
import { writeFileSync, existsSync, readFileSync } from 'node:fs'
const [,,,cmd,role,head,binding] = process.argv
const now = Date.now()
const window = { usedPercent:1,resetsAt:now+60000 }
if (cmd === 'models') console.log(JSON.stringify(['glm-5.3-flash','gpt-6-astra','gpt-6-luna','glm-5.4'].map((id,i)=>({
    executor:id.startsWith('glm')?'pi':'codex',provider:id.startsWith('glm')?'zai-coding-cn':'openai',id,displayName:id
}))))
else if (cmd === 'quota') console.log(JSON.stringify({status:'ok',queriedAt:now,fiveHour:window,sevenDay:window,
    codex:{status:'ok',updatedAt:now,windows:[{...window,window:'weekly'}]}}))
else {
    const prompt = await Bun.stdin.text()
    const task = crypto.randomUUID(), root = process.cwd(), model = binding.split('/').at(-1)
    const base = root+'/approvals/'+process.env.HAPI_PHONE_CHANNEL+'/'+task
    writeFileSync(base+'.request',JSON.stringify({task,root,model,prompt,operation:role+'/'+binding,version:head}))
    while(!existsSync(base+'.answer')) await Bun.sleep(20)
    if(JSON.parse(readFileSync(base+'.answer','utf8')).decision !== 'approved') process.exit(1)
    if (existsSync(root+'/scenario') && !existsSync(root+'/asked')) {
        const scenario = readFileSync(root+'/scenario','utf8')
        if ((scenario === 'permission' && role === 'plan') || (scenario === 'timeout' && role === 'implement') || (scenario === 'implementation' && role === 'review')) {
            writeFileSync(root+'/asked','1')
            console.log(JSON.stringify(scenario === 'timeout' ? {status:'timeout-clean',effective:model,head,cwd:root} :
              {effective:model,head,reply:JSON.stringify({kind:scenario,reason:'need decision'})}))
            process.exit(0)
        }
    }
    if (existsSync(root+'/asked') && !prompt.includes('confirmed scope')) process.exit(2)
    const cwd = root+(prompt.includes('测试先行。')?'-red':'-green')
    console.log(JSON.stringify({effective:model,reply:JSON.stringify({kind:role==='review'?'approve':'plan',reason:'ok'}),head,cwd}))
}`

function setupPhoneRepo() {
    const home = realpathSync(mkdtempSync(join(tmpdir(),'phone-worker-')))
    const git = (...args: string[]) => execFileSync('git',args,{cwd:home,env:{HOME:home,PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1'}})
    git('init','-q')
    writeFileSync(join(home,'x.ts'),'export const x = 1')
    writeFileSync(join(home,'x.test.ts'),'// suite\n')
    git('add','.')
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base')
    for (const stage of ['red','green']) git('worktree','add','-q','--detach',home+'-'+stage,'HEAD')
    writeFileSync(home+'-red/x.test.ts',"// suite\nimport {test,expect} from 'bun:test'; import {x} from './x'; test('value',()=>expect(x).toBe(2))")
    writeFileSync(home+'-green/x.ts','export const x = 2')
    writeFileSync(join(home,'phone.json'),JSON.stringify({session:'s',projects:[{
        project:'test',module:'x',directory:home,source:'x.ts',trusted:true
    }]}),{mode:0o600})
    writeFileSync(join(home,'hapi'),HAPI_STUB,{mode:0o700})
    const channel = openPhone(home)!
    return {
        home, channel, config: channel.config, store: channel.store,
        cleanup() {
            channel.db.close()
            for (const suffix of ['-red','-green','']) rmSync(home+suffix,{recursive:true,force:true})
        }
    }
}

/** 逐码决策器：seen 去重，按出现顺序对审批码执行 plan（'approve' | 'ignore' | 'deny'），验收码执行 acceptPlan。 */
function autoDecide(fx: ReturnType<typeof setupPhoneRepo>,
    plan: (waitingIndex: number, detail: string) => 'approve' | 'ignore' | 'deny' = () => 'approve',
    acceptPlan: (reviewIndex: number, detail: string) => 'accept' | 'ignore' = () => 'accept') {
    const seen = new Set<string>()
    const decisions: string[] = []
    let waiting = 0
    let review = 0
    const timer = setInterval(() => {
        const job = fx.store.current('s')!
        if (!job?.code || seen.has(job.code)) return
        seen.add(job.code)
        decisions.push(job.detail)
        if (job.state === 'review') {
            if (acceptPlan(review++, job.detail) === 'accept') receivePhone(fx.config,fx.store,'验收 '+job.code,crypto.randomUUID())
            return
        }
        if (job.state === 'waiting') {
            const action = plan(waiting++, job.detail)
            if (action === 'approve') {
                if (job.detail.startsWith('决策请求')) receivePhone(fx.config,fx.store,'继续 '+job.code+' flash',crypto.randomUUID())
                else receivePhone(fx.config,fx.store,'批准 '+job.code,crypto.randomUUID())
            }
            else if (action === 'deny') receivePhone(fx.config,fx.store,'拒绝 '+job.code,crypto.randomUUID())
        }
    },25)
    return { decisions, codes: seen, stop() { clearInterval(timer) } }
}

test('phone task runs two isolated writes, auto approves only reads and completes through a fresh decision', async () => {
    const fx = setupPhoneRepo()
    try {
        receivePhone(fx.config,fx.store,'派单 test x fix','one')
        const gate = autoDecide(fx)
        try { await processPhone(fx.home,fx.channel) } finally { gate.stop() }
        expect(fx.store.current('s')?.state).toBe('completed')
        expect(gate.decisions).toHaveLength(3)
        expect(gate.decisions[0]).toContain('x.test.ts')
        expect(gate.decisions[1]).toContain('修复 x.ts')
        expect(gate.decisions[2]).toContain('gpt-6-astra')
        expect(gate.decisions[2]).toContain('gpt-6-luna')
    } finally { fx.cleanup() }
},20000)

test('approval timeout re-dispatches the same task, reuses accepted steps and requests one fresh code', async () => {
    const fx = setupPhoneRepo()
    try {
        receivePhone(fx.config,fx.store,'派单 test x fix','one')
        // 第 1 个审批码（编写测试）批准；第 2 个（修复）故意不响应使其超时；
        // 重新派发后复用已接受步骤，只为修复步骤重申请一次新码（第 3 个）。
        const gate = autoDecide(fx, i => i === 1 ? 'ignore' : 'approve')
        try { await processPhone(fx.home,fx.channel,{decisionTimeoutMs:400}) } finally { gate.stop() }
        expect(fx.store.current('s')?.state).toBe('completed')
        expect(gate.decisions).toHaveLength(4)
        expect(gate.decisions[0]).toContain('x.test.ts')
        expect(gate.decisions[1]).toContain('修复 x.ts')
        expect(gate.decisions[2]).toContain('修复 x.ts')
        expect(gate.codes.size).toBe(4)
        // 超时重试没有重跑“编写测试”，也没有补开第三种审批。
        expect(gate.decisions.filter(d => d.includes('编写测试 x.test.ts'))).toHaveLength(1)
    } finally { fx.cleanup() }
},20000)

test('acceptance timeout re-issues the review code once then completes', async () => {
    const fx = setupPhoneRepo()
    try {
        receivePhone(fx.config,fx.store,'派单 test x fix','one')
        // 第 1 个验收码不响应使其超时换新码，第 2 个验收码通过。
        const gate = autoDecide(fx, () => 'approve', i => i === 0 ? 'ignore' : 'accept')
        try { await processPhone(fx.home,fx.channel,{decisionTimeoutMs:400}) } finally { gate.stop() }
        expect(fx.store.current('s')?.state).toBe('completed')
        const reviewCodes = gate.decisions.filter(d => d.includes('独立审查'))
        expect(reviewCodes).toHaveLength(2)
        expect(reviewCodes[1]).toContain(reviewCodes[0]!)
        expect(gate.decisions.at(-1)).toContain('换新码')
    } finally { fx.cleanup() }
},20000)

test('denial stops the task without any retry', async () => {
    const fx = setupPhoneRepo()
    try {
        receivePhone(fx.config,fx.store,'派单 test x fix','one')
        const gate = autoDecide(fx, () => 'deny')
        try { await processPhone(fx.home,fx.channel,{decisionTimeoutMs:400}) } finally { gate.stop() }
        expect(fx.store.current('s')?.state).toBe('denied')
        // 拒绝后不再产生任何新码，也不重新派发。
        expect(gate.codes.size).toBe(1)
        expect(gate.decisions).toHaveLength(1)
    } finally { fx.cleanup() }
},20000)

test('second acceptance timeout fails the task with a distinct message', async () => {
    const fx = setupPhoneRepo()
    try {
        receivePhone(fx.config,fx.store,'派单 test x fix','one')
        // 两个验收码都不响应：换一次新码后仍超时 → 失败，文案区分验收超时。
        const gate = autoDecide(fx, () => 'approve', () => 'ignore')
        try { await processPhone(fx.home,fx.channel,{decisionTimeoutMs:300}) } finally { gate.stop() }
        expect(fx.store.current('s')?.state).toBe('failed')
        expect(fx.store.current('s')?.detail).toContain('验收超时')
        expect(fx.store.current('s')?.detail).toContain('换新码')
        expect(gate.decisions.filter(d => d.includes('独立审查'))).toHaveLength(2)
    } finally { fx.cleanup() }
},20000)

test('editing existing tests stops before consultation or implementation', async () => {
    const fx = setupPhoneRepo()
    try {
        writeFileSync(fx.home+'-red/x.test.ts', '// suite changed\n')
        receivePhone(fx.config,fx.store,'派单 test x fix','scope')
        const gate = autoDecide(fx, () => 'approve')
        try { await processPhone(fx.home,fx.channel) } finally { gate.stop() }
        expect(fx.store.current('s')?.state).toBe('failed')
        expect(fx.store.current('s')?.detail).toContain('原测试被改动')
        expect(gate.decisions).toHaveLength(1)
    } finally { fx.cleanup() }
},20000)

for (const scenario of ['permission','timeout','implementation']) {
    test('phone resumes ' + scenario + ' with explicit model choice and new approval', async () => {
        const fx = setupPhoneRepo()
        try {
            writeFileSync(join(fx.home,'scenario'),scenario)
            receivePhone(fx.config,fx.store,'派单 test x fix','scenario')
            const id = fx.store.current('s')!.id
            const history: string[] = []
            const timer = setInterval(() => {
                const job = fx.store.current('s')!
                if (!job.code) return
                history.push(job.detail)
                const text = job.detail.startsWith('决策请求') ? '继续 '+job.code+' 5.4 confirmed scope'
                    : (job.state==='review'?'验收 ':'批准 ')+job.code
                receivePhone(fx.config,fx.store,text,crypto.randomUUID())
            },30)
            try { await processPhone(fx.home,fx.channel) } finally { clearInterval(timer) }
            expect(fx.store.current('s')).toMatchObject({id,state:'completed'})
            const at = history.findIndex(d => d.startsWith('决策请求'))
            expect(at).toBeGreaterThanOrEqual(0)
            expect(history[at+1]).toContain('glm-5.4')
            expect(history.at(-1)).toContain('glm-5.4 ×')
            expect(history.at(-1)).toContain('已确认调用 ' + (scenario==='implementation'?6:4))
        } finally { fx.cleanup() }
    },30000)
}
