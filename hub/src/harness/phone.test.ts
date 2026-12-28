import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openPhone, receivePhone } from './phone'
import { createMessagesRoutes } from '../web/routes/messages'
import type { SyncEngine } from '../sync/syncEngine'

test('only a direct, authorized control session can create, decide and accept; commands never reach the agent',async () => {
    const home = mkdtempSync(join(tmpdir(),'phone-'))
    const path = join(home,'phone.json')
    expect(openPhone(home)).toBeUndefined()
    writeFileSync(path,JSON.stringify({session:'phone',projects:[{project:'hapi',module:'budget',directory:home,source:'budget.ts'}]}))
    chmodSync(path,0o644)
    expect(() => openPhone(home)).toThrow()
    chmodSync(path,0o600)
    const { config, store, db } = openPhone(home)!
    const messages: string[] = []
    let sent = 0
    const app = createMessagesRoutes(() => ({
        resolveSessionAccess: (id: string) => ({ok:true,sessionId:id,session:{active:true}}),
        sendMessage: async () => {sent++},
        phoneMessage: (_: string, text: string) => messages.push(text)
    }) as unknown as SyncEngine, home)
    const post = (id: string, text: string, localId?: string) => app.request('/sessions/'+id+'/messages',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,localId})
    })
    try {
        expect(config.projects[0]!.trusted).toBe(false)
        const text = '派单 hapi budget repair'
        await post('other',text,'a')
        expect(sent).toBe(1)
        expect((await post('phone',text)).status).toBe(400)
        await post('phone','派单 hapi other test','b')
        expect(store.current('phone')).toBeNull()
        await post('phone',text,'c')
        await post('phone',text,'c')
        expect(messages.at(-1)).toContain('排队')
        const job = store.claim(Date.now())!
        expect(store.claim(Date.now())).toBeNull()
        store.move(job.id,'running','waiting','write',Date.now(),'acbd0123')
        const card = await app.request('/sessions/phone/phone')
        expect(card.headers.get('Cache-Control')).toBe('no-store')
        expect(await card.json()).toEqual({enabled:true,state:'waiting',code:'acbd0123',detail:'write',id:job.id})
        expect(await (await app.request('/sessions/other/phone')).json()).toEqual({enabled:false,state:'disabled',detail:''})
        await post('phone','批准 12341234','d')
        expect(store.current('phone')?.state).toBe('waiting')
        await post('phone','批准 acbd0123','e')
        expect(store.current('phone')?.state).toBe('approved')
        expect(receivePhone(config,store,'批准 acbd0123','f')).toContain('未生效')
        store.move(job.id,'approved','review','ok',Date.now(),'aa112233')
        await post('phone','验收 aa112233','g')
        expect(store.current('phone')?.state).toBe('accepting')
        expect(sent).toBe(1)
    } finally { db.close(); rmSync(home,{recursive:true,force:true}) }
})

test('决策请求 waiting jobs route 继续 and block plain approve', () => {
    const home = mkdtempSync(join(tmpdir(), 'phone-'))
    writeFileSync(join(home, 'phone.json'), JSON.stringify({
        session: 'phone',
        projects: [{ project: 'hapi', module: 'budget', directory: home, source: 'budget.ts' }],
    }))
    chmodSync(join(home, 'phone.json'), 0o600)
    const { config, store, db } = openPhone(home)!
    try {
        store.create('phone', 'l1', 'p', Date.now() - 10000)
        const job = store.current('phone')!
        store.move(job.id, 'queued', 'running', '', Date.now() - 9000)
        store.move(job.id, 'running', 'waiting', '决策请求 选择模型', Date.now() - 8000, 'abcd1234')
        // describe shows the continue instruction
        expect(receivePhone(config, store, '状态', 'a')).toContain('「继续 abcd1234 flash或5.4')
        // plain approve is refused and does not consume the code
        expect(receivePhone(config, store, '批准 abcd1234', 'b')).toContain('未生效')
        expect(store.current('phone')!.state).toBe('waiting')
        expect(store.current('phone')!.code).toBe('abcd1234')
        // continue with model + note
        const reply = receivePhone(config, store, '继续 abcd1234 5.4 用5.4继续', 'c')
        expect(reply).toContain('已批准本次操作')
        const done = store.current('phone')!
        expect(done.state).toBe('approved')
        expect(done.detail).toBe(JSON.stringify({ model: '5.4', note: '用5.4继续' }))
        store.move(done.id, 'approved', 'completed', 'done', Date.now())
        // continue without note
        store.create('phone', 'l2', 'p', Date.now() - 1000)
        const job2 = store.claim(Date.now())!
        store.move(job2.id, 'running', 'waiting', '决策请求 x', Date.now(), '1234abcd')
        expect(receivePhone(config, store, '继续 1234abcd flash', 'd')).toContain('已批准')
        expect(store.current('phone')!.detail).toBe(JSON.stringify({ model: 'flash', note: '' }))
        store.move(store.current('phone')!.id, 'approved', 'completed', 'done', Date.now())
        // ordinary write approval still cannot use 继续
        store.create('phone', 'l3', 'p', Date.now())
        const job3 = store.claim(Date.now())!
        store.move(job3.id, 'running', 'waiting', 'write', Date.now(), 'aaaabbbb')
        expect(receivePhone(config, store, '状态', 'normal-status')).toContain('「批准 aaaabbbb」')
        expect(receivePhone(config, store, '继续 aaaabbbb flash', 'e')).toContain('未生效')
        expect(store.current('phone')!.state).toBe('waiting')
        // deny is still allowed on a 决策请求 job
        receivePhone(config, store, '拒绝 aaaabbbb', 'e2')
        store.create('phone', 'l4', 'p', Date.now())
        const job4 = store.claim(Date.now())!
        store.move(job4.id, 'running', 'waiting', '决策请求 y', Date.now(), 'ccccdddd')
        expect(receivePhone(config, store, '拒绝 ccccdddd', 'f')).toContain('已拒绝')
        expect(store.current('phone')!.state).toBe('denied')
    } finally { db.close(); rmSync(home, { recursive: true, force: true }) }
})

 test('control input is transcript history during CLI reconnect', async () => {
    const { SyncEngine } = await import('../sync/syncEngine')
    const messages = {
        addMessage: (_: string, content: unknown) => {
            expect(content).toMatchObject({role:'user',meta:{sentFrom:'cli'}})
            return {createdAt:1}
        },
        markMessagesInvoked: (...args:unknown[]) => expect(args[3]).toEqual({agentDelivered:false})
    }
    SyncEngine.prototype.phoneMessage.call({store:{messages}, sessionCache:{syncReadState:()=>{}}, eventPublisher:{emit:()=>{}}} as unknown as SyncEngine,
        'phone','批准 00000000','local')
})

test('phone receipts update the native session head before emitting a final Pi message', async () => {
    const { SyncEngine } = await import('../sync/syncEngine')
    const calls: string[] = []
    const engine = {
        store: {messages: {addMessage: (_: string,content: unknown) => ({id:'m',seq:2,createdAt:12,invokedAt:12,content})}},
        sessionCache: {syncReadState:(session: string) => calls.push(session)},
        eventPublisher: {emit: (event: unknown) => {
            calls.push('emit')
            expect(event).toMatchObject({type:'message-received',sessionId:'phone',message:{
                invokedAt:12,content:{role:'agent',meta:{sentFrom:'cli'},content:{
                    type:'codex',data:{type:'message',message:'approval',streamSnapshot:true,id:expect.any(String)}
                }}
            }})
        }}
    }
    SyncEngine.prototype.phoneMessage.call(engine as unknown as SyncEngine,'phone','approval')
    expect(calls).toEqual(['phone','emit'])
})
