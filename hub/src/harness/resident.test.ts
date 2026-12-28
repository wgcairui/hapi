import { test, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Ledger } from './ledger'
import { openPhone } from './phone'
import { poll, recoverPhone } from './resident'
import { selectMessage } from './runner'
import { verifiedTask } from './verified'

test('resident claims one fresh message, leaves idle and expired registrations alone', async () => {
    const home = mkdtempSync(join(tmpdir(),'hapi-resident-'))
    const path = join(home,'dispatch-arm.json')
    const now = Date.now()
    const registration = {session:'s',marker:'TASK-12',head:'d'.repeat(40),source:'x.ts',directory:home,since:now,until:now+60000}
    let count = 0
    const receive = async () => ({id:'id',text:'TASK-12 fix'})
    const execute = async () => { count++ }
    try {
        expect(() => selectMessage([{id:'id',createdAt:now-1,content:{role:'user',meta:{sentFrom:'webapp'},
            content:{type:'text',text:'TASK-12 old'}}}], 'TASK-12', now)).toThrow()
        for (const until of [now-1, now+60000]) {
            writeFileSync(path,JSON.stringify({...registration,until}),{mode:0o600})
            await poll(home, receive, execute)
            expect(existsSync(path)).toBe(until < now)
        }
        await poll(home,receive,execute)
        expect(count).toBe(1)
        writeFileSync(path,JSON.stringify(registration),{mode:0o600})
        await poll(home, receive, async (...args) => { args[6]?.('existing','completed') })
        expect(await Bun.file(join(home,'dispatch-status.json')).json()).toMatchObject({task:'existing',state:'completed'})
    } finally { rmSync(home,{recursive:true,force:true}) }
})

for (const mode of ['pass','fail','blocked']) {
    test.skipIf(process.platform !== 'darwin')('isolated regression, consultation and independent review: '+mode, async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(),'hapi-verified-')))
        const ledger = new Ledger(':memory:')
        const task = ledger.createTask().id
        const git = (...args:string[]) => execFileSync('git',args,{cwd:root,env:{HOME:root,PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1'},encoding:'utf8'}).trim()
        try {
            git('init','-q')
            writeFileSync(join(root,'x.ts'),'export const x = 1')
            writeFileSync(join(root,'x.test.ts'),'// suite\n')
            git('add','.')
            git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base')
            const head = git('rev-parse','HEAD')
            git('worktree','add','-q','--detach',root+'-repair',head)
            writeFileSync(join(root,'x.test.ts'),"// suite\nimport {test,expect} from 'bun:test'; import {x} from './x'; test('value',()=>expect(x).toBe(2))")
            writeFileSync(join(root+'-repair','x.ts'),'export const x = '+(mode === 'fail' ? 3 : 2))
            const calls:string[] = []
            const start = () => verifiedTask(ledger,task,'s',head,'x.ts','fix x',async (role,prompt,_,key) => {
                calls.push(key)
                if (key === 'plan') expect(prompt).toContain('Expected: 2')
                if (key === 'review') expect(prompt).toContain('"kind":"…"')
                ledger.addStep(task,{key})
                ledger.acceptStep(task,key)
                return {effective:role,reply: key === 'plan' ? '{"kind":"plan","reason":"在边界处补齐处理"}' : mode === 'blocked' ? '{"kind":"permission","reason":"缺少审查所需权限"}' : '{"kind":"approve","reason":"变更与证据一致"}',cwd:key==='regression'?root:root+'-repair'}
            })
            if (mode === 'pass') await start()
            else await expect(start()).rejects.toThrow(mode === 'fail' ? 'Attempt limit' : 'Independent review')
            expect(calls).toEqual(['regression','plan','implement',...(mode==='fail'?[]:['review'])])
            expect(ledger.complete(task)).toBe(mode==='pass')
        } finally {
            ledger.close()
            rmSync(root+'-repair',{recursive:true,force:true})
            rmSync(root,{recursive:true,force:true})
        }
    })
}

test('only capacity waits retry after cooldown, never uncertain executions', async () => {
    const home = mkdtempSync(join(tmpdir(),'hapi-wait-'))
    const status = join(home,'dispatch-status.json')
    const now = Date.now()
    const registration = {session:'s',marker:'TASK-12',head:'d'.repeat(40),source:'x.ts',directory:home,since:now,until:now+60000}
    let count = 0
    const receive = async () => ({id:'id',text:'TASK-12 fix'})
    const execute = async () => { count++; throw new Error(count===1?'Waiting for capacity':'Unconfirmed execution') }
    try {
        writeFileSync(join(home,'dispatch-arm.json'),JSON.stringify(registration),{mode:0o600})
        await poll(home,receive,execute)
        await poll(home,receive,execute)
        expect(count).toBe(1)
        for (const state of ['waiting-for-capacity','operator-required']) {
            writeFileSync(status,JSON.stringify({state,time:now-61000}))
            await poll(home,receive,execute)
            expect(count).toBe(2)
        }
    } finally { rmSync(home,{recursive:true,force:true}) }
})

for (const state of ['waiting','running','review']) {
    test('restart protects phone decision in ' + state, () => {
        const home = mkdtempSync(join(tmpdir(),'recover-phone-'))
        writeFileSync(join(home,'phone.json'),JSON.stringify({session:'s',projects:[]}),{mode:0o600})
        const phone = openPhone(home)!
        const ledger = new Ledger(join(home,'dispatch.sqlite'))
        try {
            const id = phone.store.create('s','m','{}',1)
            phone.store.claim(2)
            phone.store.move(id,'running',state,'',3,'deadbeef')
            const task = ledger.createTask({dedupKey:JSON.stringify(['s',id])})
            ledger.addStep(task.id,{key:'implement'})
            if (state !== 'review') ledger.reserve(task.id,'implement','s','pi','{}',80,false)
            recoverPhone(home,phone)
            expect(phone.store.current('s')?.state).toBe(state === 'running' ? 'failed' : 'queued')
            expect(phone.store.decide('s','deadbeef',state === 'review' ? 'accept' : 'approve',4)).toBe(false)
            if (state === 'waiting') expect(ledger.reserve(task.id,'implement','s','pi','{}',80,false)).toBeDefined()
        } finally {
            phone.db.close()
            ledger.close()
            rmSync(home,{recursive:true,force:true})
        }
    })
}
