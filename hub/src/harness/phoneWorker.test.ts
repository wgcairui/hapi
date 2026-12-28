import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPhone, receivePhone } from './phone'
import { processPhone } from './phoneWorker'

test('phone task runs two isolated writes, auto approves only reads and completes through a fresh decision', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(),'phone-worker-')))
    const git = (...args: string[]) => execFileSync('git',args,{cwd:home,env:{HOME:home,PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1'}})
    let channel: ReturnType<typeof openPhone>
    try {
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
        writeFileSync(join(home,'hapi'),`#!/usr/bin/env bun
import { writeFileSync, existsSync, readFileSync } from 'node:fs'
const [,,,cmd,role,head,binding] = process.argv
const now = Date.now()
const window = { usedPercent:1,resetsAt:now+60000 }
if (cmd === 'models') console.log(JSON.stringify(['glm-5.3-flash','gpt-6-astra','gpt-6-luna'].map((id,i)=>({
    executor:i?'codex':'pi',provider:i?'openai':'zai-coding-cn',id,displayName:id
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
    const cwd = root+(prompt.includes('测试先行。')?'-red':'-green')
    console.log(JSON.stringify({effective:model,reply:'APPROVE',head,cwd}))
}`,{mode:0o700})
        channel = openPhone(home)!
        const {config,store} = channel
        receivePhone(config,store,'派单 test x fix','one')
        const decisions: string[] = []
        const timer = setInterval(() => {
            const job = store.current('s')!
            if (job.code) {
                decisions.push(job.detail)
                receivePhone(config,store,(job.state === 'review'?'验收 ':'批准 ')+job.code,crypto.randomUUID())
            }
        },50)
        try { await processPhone(home,channel) } finally { clearInterval(timer) }
        expect(store.current('s')?.state).toBe('completed')
        expect(decisions).toHaveLength(3)
        expect(decisions[0]).toContain('x.test.ts')
        expect(decisions[1]).toContain('修复 x.ts')
        expect(decisions[2]).toContain('gpt-6-astra')
        expect(decisions[2]).toContain('gpt-6-luna')
    } finally {
        channel?.db.close()
        for (const suffix of ['-red','-green','']) rmSync(home+suffix,{recursive:true,force:true})
    }
},20000)
