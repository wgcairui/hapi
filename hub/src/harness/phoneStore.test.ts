import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { PhoneStore } from './phoneStore'

function newStore(): PhoneStore {
    return new PhoneStore(new Database(':memory:'))
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('PhoneStore', () => {
    test('create returns a fresh UUID and records the job', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', '{"p":1}', 1000)
        expect(id).toMatch(UUID_RE)
        const job = s.current('sess-a')
        expect(job).not.toBeNull()
        expect(job!.id).toBe(id)
        expect(job!.session).toBe('sess-a')
        expect(job!.payload).toBe('{"p":1}')
        expect(job!.state).toBe('queued')
        expect(job!.detail).toBe('')
        expect(job!.code).toBeNull()
    })

    test('replay with identical payload returns the original id without re-executing', () => {
        const s = newStore()
        const a = s.create('sess-a', 'l1', 'payload-x', 1000)
        const b = s.create('sess-a', 'l1', 'payload-x', 2000)
        expect(b).toBe(a)
        const job = s.current('sess-a')
        expect(job!.updated).toBe(1000) // not re-written
    })

    test('replay with conflicting payload throws', () => {
        const s = newStore()
        s.create('sess-a', 'l1', 'payload-x', 1000)
        expect(() => s.create('sess-a', 'l1', 'payload-y', 2000)).toThrow()
    })

    test('at most one non-terminal job per session', () => {
        const s = newStore()
        s.create('sess-a', 'l1', 'p1', 1000)
        expect(() => s.create('sess-a', 'l2', 'p2', 1100)).toThrow()
        // terminal states free the slot
        const id = s.create('sess-b', 'l1', 'p1', 1000)
        expect(s.move(id, 'queued', 'failed', 'boom', 1100)).toBe(true)
        expect(s.create('sess-b', 'l2', 'p2', 1200)).not.toBe(id)
        // replay of a terminal record still returns the original id
        expect(s.create('sess-b', 'l1', 'p1', 1300)).toBe(id)
    })

    test('current returns the most recent record, or null', () => {
        const s = newStore()
        expect(s.current('nope')).toBeNull()
        s.create('sess-a', 'l1', 'p1', 1000)
        const id2 = s.create('sess-a', 'l1', 'p1', 1000) // replay, same record
        void id2
        s.move(s.current('sess-a')!.id, 'queued', 'failed', 'x', 5000)
        const job = s.current('sess-a')!
        expect(job.state).toBe('failed')
        expect(job.updated).toBe(5000)
    })

    test('claim atomically moves queued -> running and returns the record', () => {
        const s = newStore()
        expect(s.claim(1000)).toBeNull()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        const job = s.claim(1100)
        expect(job!.id).toBe(id)
        expect(job!.state).toBe('running')
        expect(job!.updated).toBe(1100)
        // already claimed — nothing left
        expect(s.claim(1200)).toBeNull()
    })

    test('concurrent claim: each queued job claimed exactly once', () => {
        const s = newStore()
        const ids = new Set<string>()
        for (let i = 0; i < 10; i++) {
            ids.add(s.create(`sess-${i}`, 'l1', 'p', 1000 + i))
        }
        const claimed: string[] = []
        // bun:sqlite is synchronous per connection; hammer claim until exhausted
        for (let i = 0; i < 20; i++) {
            const job = s.claim(2000)
            if (job) claimed.push(job.id)
        }
        expect(claimed.length).toBe(10)
        expect(new Set(claimed).size).toBe(10)
        for (const id of claimed) expect(ids.has(id)).toBe(true)
        // no queued jobs remain
        expect(s.claim(3000)).toBeNull()
    })

    test('move is a CAS restricted to non-terminal states', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        expect(s.move(id, 'queued', 'waiting', 'need approval', 1100, '1234')).toBe(true)
        let job = s.current('sess-a')!
        expect(job.state).toBe('waiting')
        expect(job.detail).toBe('need approval')
        expect(job.code).toBe('1234')
        // wrong `from` fails
        expect(s.move(id, 'queued', 'approved', 'x', 1200)).toBe(false)
        job = s.current('sess-a')!
        expect(job.state).toBe('waiting')
        // terminal states are immutable
        expect(s.move(id, 'waiting', 'denied', 'no', 1300)).toBe(true)
        expect(s.move(id, 'denied', 'queued', 'x', 1400)).toBe(false)
        expect(s.move(id, 'waiting', 'completed', 'x', 1400)).toBe(false)
        expect(s.current('sess-a')!.state).toBe('denied')
        // move without a code clears any pending code
        const id2 = s.create('sess-a', 'l2', 'p2', 1500)
        s.move(id2, 'queued', 'waiting', 'x', 1600, '9999')
        expect(s.current('sess-a')!.code).toBe('9999')
        s.move(id2, 'waiting', 'review', 'x', 1700)
        expect(s.current('sess-a')!.code).toBeNull()
        // unknown id fails
        expect(s.move('missing-id', 'queued', 'running', 'x', 1800)).toBe(false)
    })

    test('decide: approve on waiting', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', 'd', 1100, 'ABC123')
        expect(s.decide('sess-a', 'ABC123', 'approve', 1200)).toBe(true)
        const job = s.current('sess-a')!
        expect(job.state).toBe('approved')
        expect(job.code).toBeNull()
        // replay forbidden: code cleared
        expect(s.decide('sess-a', 'ABC123', 'approve', 1300)).toBe(false)
        expect(s.decide('sess-a', 'ABC123', 'deny', 1300)).toBe(false)
    })

    test('decide: deny on waiting', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', 'd', 1100, 'K1')
        expect(s.decide('sess-a', 'K1', 'deny', 1200)).toBe(true)
        expect(s.current('sess-a')!.state).toBe('denied')
    })

    test('decide: accept only on review', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'review', 'd', 1100, 'K2')
        expect(s.decide('sess-a', 'K2', 'approve', 1200)).toBe(false) // wrong state/decision pair
        expect(s.decide('sess-a', 'K2', 'accept', 1300)).toBe(true)
        expect(s.current('sess-a')!.state).toBe('accepting')
        expect(s.current('sess-a')!.code).toBeNull()
    })

    test('decide: session isolation and wrong code', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', 'd', 1100, 'K3')
        expect(s.decide('sess-b', 'K3', 'approve', 1200)).toBe(false)
        expect(s.decide('sess-a', 'WRONG', 'approve', 1200)).toBe(false)
        expect(s.current('sess-a')!.state).toBe('waiting')
    })

    test('decide: codes expire after five minutes', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', 'd', 1100, 'K4')
        const issuedAt = 1100
        expect(s.decide('sess-a', 'K4', 'approve', issuedAt + 5 * 60 * 1000 - 1)).toBe(true)

        // fresh code, just past expiry
        const id2 = s.create('sess-b', 'l1', 'p1', 2000)
        s.move(id2, 'queued', 'waiting', 'd', 2100, 'K5')
        expect(s.decide('sess-b', 'K5', 'approve', 2100 + 5 * 60 * 1000 + 1)).toBe(false)
        expect(s.current('sess-b')!.state).toBe('waiting')
        // exact boundary expires
        expect(s.decide('sess-b', 'K5', 'approve', 2100 + 5 * 60 * 1000)).toBe(false)
    })

    test('decide never leaves a partially consumed code (transactional)', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', 'd', 1100, 'K6')
        // wrong decision for state: no mutation at all
        expect(s.decide('sess-a', 'K6', 'accept', 1200)).toBe(false)
        const job = s.current('sess-a')!
        expect(job.state).toBe('waiting')
        expect(job.code).toBe('K6')
    })

    test('decideContinue: atomic session+code+TTL check, clears code and stores JSON detail', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', '决策请求 选择模型', 1100, 'abcd1234')
        // wrong session / wrong code: nothing changes
        expect(s.decideContinue('sess-b', 'abcd1234', 'flash', '', 1200)).toBe(false)
        expect(s.decideContinue('sess-a', '0000abcd', 'flash', '', 1200)).toBe(false)
        // expired code
        expect(s.decideContinue('sess-a', 'abcd1234', 'flash', '', 1100 + 5 * 60 * 1000)).toBe(false)
        // success
        expect(s.decideContinue('sess-a', 'abcd1234', '5.4', '使用 5.4 继续处理', 1200)).toBe(true)
        const job = s.current('sess-a')!
        expect(job.state).toBe('approved')
        expect(job.code).toBeNull()
        expect(job.detail).toBe(JSON.stringify({ model: '5.4', note: '使用 5.4 继续处理' }))
        // single use: replay rejected
        expect(s.decideContinue('sess-a', 'abcd1234', 'flash', '', 1300)).toBe(false)
    })

    test('decideContinue: only waiting jobs marked 决策请求 qualify', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        // ordinary write approval waiting detail cannot continue
        s.move(id, 'queued', 'waiting', 'write approval', 1100, '11111111')
        expect(s.decideContinue('sess-a', '11111111', 'flash', '', 1200)).toBe(false)
        expect(s.current('sess-a')!.state).toBe('waiting')
        // review state cannot continue
        s.move(id, 'waiting', 'review', '决策请求 x', 1300, '22222222')
        expect(s.decideContinue('sess-a', '22222222', 'flash', '', 1400)).toBe(false)
    })

    test('decide: plain approve is blocked on 决策请求 waiting jobs; deny still allowed', () => {
        const s = newStore()
        const id = s.create('sess-a', 'l1', 'p1', 1000)
        s.move(id, 'queued', 'waiting', '决策请求 选择模型', 1100, '33333333')
        expect(s.decide('sess-a', '33333333', 'approve', 1200)).toBe(false)
        expect(s.current('sess-a')!.state).toBe('waiting')
        expect(s.current('sess-a')!.code).toBe('33333333')
        expect(s.decide('sess-a', '33333333', 'deny', 1200)).toBe(true)
        expect(s.current('sess-a')!.state).toBe('denied')
    })
})
