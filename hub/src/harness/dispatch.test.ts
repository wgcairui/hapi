import { ApprovalNotGranted } from './dispatch'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { candidates, dispatch, developmentText, needsPlan } from './dispatch'
import { samples, selectMessage } from './runner'
import { Router } from './router'
import { Budget } from './budget'

const models = candidates([
    { executor: 'codex', provider: 'openai', id: 'gpt-6-astra', displayName: 'GPT-6-Astra' },
    { executor: 'codex', provider: 'openai', id: 'gpt-6-luna', displayName: 'GPT-6-Luna' },
    { executor: 'pi', provider: 'zai-coding-cn', id: 'glm-5.3-flash', displayName: 'Flash' },
    { executor: 'pi', provider: 'openai', id: 'paid', displayName: 'ignore' }
])

test('one marked user message, never an assistant echo or duplicate', () => {
    const message = (role: string) => ({
        id: 'u', content: { role, meta: { sentFrom: 'webapp' }, content: { type: 'text', text: 'TEST-1 fix' } }
    })
    expect(selectMessage([message('assistant'), message('user')], 'TEST-1').text).toBe('TEST-1 fix')
    expect(() => selectMessage([message('assistant')], 'TEST-1')).toThrow()
    expect(() => selectMessage([message('user'), message('user')], 'TEST-1')).toThrow()
})

test('incomplete GLM snapshots cannot grant dispatch', () => {
    const window = { usedPercent: 1, resetsAt: 2000 }
    const raw = { status: 'ok', queriedAt: 1000, fiveHour: window }
    expect(samples(raw)).toHaveLength(0)
    expect(samples({ ...raw, sevenDay: { ...window, usedPercent: -1 } })).toHaveLength(0)
    expect(samples({ ...raw, sevenDay: window })).toHaveLength(2)
})

test('Flash takes intake, risk triggers Astra, Flash implements, independent Luna reviews', () => {
    const router = new Router()
    const budget = new Budget()
    budget.update(['pi', 'codex'].map(pool => ({ pool, window:'weekly', usedPercent:2, resetsAt:3000, sampledAt:1000 })))
    const route = (role: string) => router.choose(role, models, 1200, pool => {
        const available = budget.remaining(pool, 1200)
        return available === null ? null : available / 100
    }, role === 'plan').selected?.id
    expect(needsPlan('额度窗口', 'OK')).toBe(true)
    expect(needsPlan('typo', 'ESCALATE conflict')).toBe(true)
    expect(needsPlan('typo', 'OK')).toBe(false)
    expect(['inspect','plan','implement','review'].map(route)).toEqual([
        'glm-5.3-flash', 'gpt-6-astra', 'glm-5.3-flash', 'gpt-6-luna'
    ])
    budget.update([{ pool:'pi', window:'weekly', usedPercent:100, resetsAt:3000, sampledAt:1100 }])
    expect(route('inspect')).toBe('gpt-6-luna')
    expect(route('implement')).toBeUndefined()
    budget.update([{ pool:'codex', window:'weekly', usedPercent:99, resetsAt:3000, sampledAt:1100 }])
    expect(route('review')).toBeUndefined()
    expect(route('plan')).toBe('gpt-6-astra')
})

test('remove only the intake acknowledgement instruction before handoff', () => {
    expect(developmentText('TASK-1 开发。交给调度器处理，本会话只回复已登记，不调用工具。')).toBe('TASK-1 开发。')
    expect(developmentText('TASK-1 保留已登记文案')).toBe('TASK-1 保留已登记文案')
})

test('restart resumes after quota wait, deduplicates results and stops on mismatched execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-dispatch-'))
    const repo = join(dir, 'repo')
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd: repo, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8'
    })
    try {
        mkdirSync(repo)
        git('init','-q')
        writeFileSync(join(repo,'file'), 'old')
        git('add','file')
        git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base')
        const message = { id:'one', text:'TEST-1 quota' }
        let stopped = true
        let mismatch = false
        const seen: string[] = []
        const call = (_: string, args: string[]) => {
            if (args[0] === 'models') return models.map(m => ({
                executor:m.pool, provider:m.pool === 'pi' ? 'zai-coding-cn' : 'openai', id:m.id, displayName:m.id
            }))
            if (args[0] === 'quota') {
                const now = Date.now()
                const window = {usedPercent:1,resetsAt:now+60000}
                return {status:'ok',queriedAt:now,fiveHour:window,sevenDay:window,
                    codex:{status:stopped ? 'error':'ok',updatedAt:now,windows:[{...window,window:'weekly'}]}}
            }
            seen.push(args[1]!)
            if (args[1] === 'implement') writeFileSync(join(repo,'file'), 'new')
            return { head:args[2],reply:'analysis',cwd:repo,effective:mismatch ? 'wrong' : args[3]!.split('/').pop() }
        }
        const start = () => dispatch(dir, 's', message, repo, call)
        await expect(start()).rejects.toThrow('Waiting')
        expect(seen).toEqual(['review'])
        stopped = false
        await start()
        await start()
        expect(seen).toEqual(['review','plan','implement','review'])
        for (let i = 0; i < 3; i++) {
            await expect(dispatch(dir,'s',{ ...message,id:'deny'+i },repo,(home,args) => {
                if (args[0] !== 'run') return call(home,args)
                throw new ApprovalNotGranted('denied')
            })).rejects.toThrow('denied')
        }
        mismatch = true
        message.id = 'two'
        await expect(start()).rejects.toThrow('mismatch')
        await expect(start()).rejects.toThrow('reconciliation')
        expect(seen).toHaveLength(5)
        for (const kind of ['BUSINESS','PERMISSION']) {
            let count = 0
            const blocked = () => dispatch(dir,'s',{...message,id:kind},repo,(home,args) => {
                if (args[0] !== 'run') return call(home,args)
                count++
                return {head:args[2],reply:kind+'\nwaiting',effective:args[3]!.split('/').pop()}
            }, {source:'example.ts',head:git('rev-parse','HEAD').trim()})
            await expect(blocked()).rejects.toThrow('Operator decision')
            await expect(blocked()).rejects.toThrow('Pending operator')
            expect(count).toBe(1)
        }
        rmSync(repo,{recursive:true})
        await expect(start()).rejects.toThrow()
        expect(existsSync(repo)).toBe(false)
    } finally {
        rmSync(dir,{recursive:true,force:true})
    }
})

test('bounded backoff retries transient query errors, never quota rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-dispatch-retry-'))
    const repo = join(dir, 'repo')
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd: repo, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8'
    })
    const raw = models.map(m => ({ executor:m.pool, provider:m.pool === 'pi' ? 'zai-coding-cn' : 'openai', id:m.id, displayName:m.id }))
    const quota = (usedPercent: number) => {
        const now = Date.now()
        const window = { usedPercent, resetsAt: now + 60000 }
        return { status:'ok', queriedAt:now, fiveHour:window, sevenDay:window,
            codex:{ status:'ok', updatedAt:now, windows:[{ ...window, window:'weekly' }] } }
    }
    const runMock = (repo: string, args: string[]) => {
        if (args[1] === 'implement') writeFileSync(join(repo,'file'), 'new')
        return { head:args[2], reply:'analysis', cwd:repo, effective:args[3]!.split('/').pop() }
    }
    try {
        mkdirSync(repo)
        git('init','-q')
        writeFileSync(join(repo,'file'), 'old')
        git('add','file')
        git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base')

        // Persistent quota failure: bounded retries (1 + queryRetries) then waits.
        let quotaCalls = 0
        await expect(dispatch(dir,'r1',{ id:'q1', text:'TEST-1 quota' },repo,(home,args) => {
            if (args[0] === 'models') return raw
            if (args[0] === 'quota') { quotaCalls++; throw new Error('transient quota') }
            return runMock(repo,args)
        })).rejects.toThrow('Waiting')
        expect(quotaCalls).toBe(4)

        // Quota rejection (exhausted pools present in the snapshot) is not retried.
        let rejectedCalls = 0
        await expect(dispatch(dir,'r2',{ id:'q2', text:'TEST-1 quota' },repo,(home,args) => {
            if (args[0] === 'models') return raw
            if (args[0] === 'quota') { rejectedCalls++; return quota(100) }
            return runMock(repo,args)
        })).rejects.toThrow('Waiting')
        expect(rejectedCalls).toBe(1)

        // Transient quota errors recover via backoff and dispatch completes.
        let flakyQuota = 0
        let quotaTotal = 0
        await dispatch(dir,'r3',{ id:'q3', text:'TEST-1 quota' },repo,(home,args) => {
            if (args[0] === 'models') return raw
            if (args[0] === 'quota') { quotaTotal++; if (quotaTotal <= 2) { flakyQuota++; throw new Error('transient quota') } return quota(1) }
            return runMock(repo,args)
        })
        expect(flakyQuota).toBe(2)
        expect(quotaTotal).toBeGreaterThan(2)

        // Transient model discovery errors recover via backoff.
        let modelCalls = 0
        await dispatch(dir,'r4',{ id:'q4', text:'TEST-1 quota' },repo,(home,args) => {
            if (args[0] === 'models') { modelCalls++; if (modelCalls <= 2) throw new Error('transient models'); return raw }
            if (args[0] === 'quota') return quota(1)
            return runMock(repo,args)
        })
        expect(modelCalls).toBe(3)
    } finally {
        rmSync(dir,{recursive:true,force:true})
    }
})
