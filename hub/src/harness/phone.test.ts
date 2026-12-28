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
