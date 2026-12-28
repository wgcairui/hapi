import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Ledger } from './ledger'

describe('Ledger', () => {
    let dir: string
    let dbPath: string
    let ledger: Ledger

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'hapi-ledger-'))
        dbPath = join(dir, 'ledger.sqlite')
        ledger = new Ledger(dbPath)
    })

    afterEach(() => {
        ledger.close()
        rmSync(dir, { recursive: true, force: true })
    })

    // ------------------------------------------------------------------ tasks

    test('task dedup: same dedupKey returns the existing task without creating a new one', () => {
        const a = ledger.createTask({ dedupKey: 'task-1' })
        const b = ledger.createTask({ dedupKey: 'task-1' })
        expect(b.id).toBe(a.id)
        expect(ledger.createTask({ dedupKey: 'other' }).id).not.toBe(a.id)
    })

    test('task dedup does not resurrect a cancelled task', () => {
        const task = ledger.createTask({ dedupKey: 'task-1' })
        ledger.cancelTask(task.id)
        const again = ledger.createTask({ dedupKey: 'task-1' })
        expect(again.id).toBe(task.id)
        expect(again.status).toBe('cancelled')
    })

    // ------------------------------------------------------------------ steps

    test('addStep is idempotent per task+key and rejects unknown deps', () => {
        const task = ledger.createTask()
        const step = ledger.addStep(task.id, { key: 's1', payload: 'p' })
        const again = ledger.addStep(task.id, { key: 's1' })
        expect(again.id).toBe(step.id)
        expect(again.deps).toEqual([])
        expect(() => ledger.addStep(task.id, { key: 's2', deps: ['missing'] })).toThrow(/unknown steps/)
    })

    test('listReadySteps only returns steps whose deps are explicitly accepted', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        ledger.addStep(task.id, { key: 'b', deps: ['a'] })

        expect(ledger.listReadySteps(task.id).map((s) => s.key)).toEqual(['a'])

        // Consumption alone must not advance the dependency.
        const attempt = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd1')
        ledger.markConsumed(attempt.attempt.id)
        expect(ledger.listReadySteps(task.id).map((s) => s.key)).toEqual(['a'])

        // Explicit acceptance unblocks the dependent.
        ledger.acceptStep(task.id, 'a', 'result-a')
        expect(ledger.listReadySteps(task.id).map((s) => s.key)).toEqual(['b'])
    })

    test('acceptStep keeps the existing result on repeat acceptance and preserves accepted results', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        expect(ledger.acceptStep(task.id, 'a', 'first')).toBe(true)
        expect(ledger.getStep(task.id, 'a')?.result).toBe('first')
        expect(ledger.acceptStep(task.id, 'a', 'second')).toBe(true)
        expect(ledger.getStep(task.id, 'a')?.result).toBe('first')
    })

    test('acceptStep does not unblock dependents when a dependency is not accepted', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        ledger.addStep(task.id, { key: 'b', deps: ['a'] })
        // accept b out of order: rejected because a is not accepted
        expect(ledger.acceptStep(task.id, 'b', 'skip')).toBe(false)
        expect(ledger.getStep(task.id, 'b')?.status).toBe('ready')
    })

    // ---------------------------------------------------------------- attempts

    test('beginAttempt dedup: same dedupKey returns the existing attempt', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        const first = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        expect(first.deduplicated).toBe(false)
        expect(() => ledger.beginAttempt(task.id, 'a', 'sess-2', 'd-1')).toThrow('scope mismatch')
        const second = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        expect(second.deduplicated).toBe(true)
        expect(second.attempt.id).toBe(first.attempt.id)
        expect(second.attempt.sessionId).toBe('sess-1')
    })

    test('attempts are dynamic: after failure a fresh attempt can begin on the same step', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        const a1 = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        expect(ledger.failAttempt(a1.attempt.id)).toBe(true)
        const a2 = ledger.beginAttempt(task.id, 'a', 'sess-2', 'd-2')
        expect(a2.deduplicated).toBe(false)
        expect(a2.attempt.id).not.toBe(a1.attempt.id)
        expect(ledger.getStep(task.id, 'a')?.status).toBe('ready')
    })

    test('beginAttempt rejects attempts on blocked, accepted, cancelled steps/tasks', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        ledger.addStep(task.id, { key: 'b', deps: ['a'] })
        expect(() => ledger.beginAttempt(task.id, 'b', 's', 'x')).toThrow(/unmet dependency/)
        ledger.acceptStep(task.id, 'a')
        expect(() => ledger.beginAttempt(task.id, 'a', 's', 'x')).toThrow(/attempts cannot begin/)
        const t2 = ledger.createTask({ dedupKey: 't2' })
        ledger.addStep(t2.id, { key: 'a' })
        ledger.cancelTask(t2.id)
        expect(() => ledger.beginAttempt(t2.id, 'a', 's', 'y')).toThrow(/attempts cannot begin/)
        expect(() => ledger.addStep(t2.id, { key: 'z' })).toThrow(/steps cannot be added/)
    })

    // --------------------------------------------------- receipts and recovery

    test('session created but first message delivery failed: recovery redelivers without duplicates', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        // Attempt registered, delivery failed before consumption.
        const { attempt } = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        expect(attempt.status).toBe('delivered')

        const report = ledger.recover()
        expect(report.redeliver.map((a) => a.dedupKey)).toEqual(['d-1'])
        expect(report.reack).toEqual([])

        // Redelivery with the same dedupKey does not create a second attempt.
        const redelivered = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        expect(redelivered.deduplicated).toBe(true)
        expect(redelivered.attempt.id).toBe(attempt.id)
    })

    test('message consumed but ack lost: recovery only re-acks and does not re-execute', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        const { attempt } = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        ledger.markConsumed(attempt.id)

        const report = ledger.recover()
        expect(report.redeliver).toEqual([])
        expect(report.reack.map((a) => a.dedupKey)).toEqual(['d-1'])

        // Recovery only supplements the confirmation.
        expect(ledger.ackAttempt(attempt.id)).toBe(true)
        expect(ledger.getAttempt(attempt.id)?.status).toBe('acked')
        // Consumption + ack still did not advance the step.
        expect(ledger.getStep(task.id, 'a')?.status).toBe('ready')
    })

    test('state survives restart (reopen the same database file)', () => {
        const task = ledger.createTask({ dedupKey: 'persist-1' })
        ledger.addStep(task.id, { key: 'a', payload: 'payload-1' })
        const { attempt } = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        ledger.markConsumed(attempt.id)
        ledger.acceptStep(task.id, 'a', 'kept-result')
        ledger.close()

        const reopened = new Ledger(dbPath)
        try {
            expect(reopened.getTask(task.id)?.dedupKey).toBe('persist-1')
            expect(reopened.getStep(task.id, 'a')?.result).toBe('kept-result')
            expect(reopened.getAttempt(attempt.id)?.status).toBe('consumed')
            expect(reopened.recover().reack.map((a) => a.dedupKey)).toEqual(['d-1'])
        } finally {
            reopened.close()
        }
    })

    // ------------------------------------------------------------- cancellation

    test('cancel: late results do not trigger continuation', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        ledger.addStep(task.id, { key: 'b', deps: ['a'] })
        const { attempt } = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        ledger.cancelTask(task.id)

        // Late consumption/ack of the cancelled attempt is ignored.
        expect(ledger.markConsumed(attempt.id)).toBe(false)
        expect(ledger.ackAttempt(attempt.id)).toBe(false)
        // Late acceptance of a cancelled step is rejected.
        expect(ledger.acceptStep(task.id, 'a', 'late')).toBe(false)
        // No ready steps remain after cancellation.
        expect(ledger.listReadySteps(task.id)).toEqual([])
        // The attempt was transitioned to cancelled by cancelTask itself.
        expect(ledger.getAttempt(attempt.id)?.status).toBe('cancelled')
        // Recovery reports nothing in flight: nothing to redeliver or re-ack.
        const report = ledger.recover()
        expect(report.redeliver).toEqual([])
        expect(report.reack).toEqual([])
        expect(report.cancelled).toEqual([])
        // A redelivery with the same dedupKey cannot resurrect work: it returns
        // the existing (cancelled) attempt instead of creating a new one.
        const resurrect = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        expect(resurrect.deduplicated).toBe(true)
        expect(resurrect.attempt.id).toBe(attempt.id)
        expect(resurrect.attempt.status).toBe('cancelled')
        // A fresh dedupKey is rejected outright.
        expect(() => ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-new')).toThrow(/attempts cannot begin/)
    })

    test('cancel is idempotent and repeated cancelTask returns false', () => {
        const task = ledger.createTask()
        expect(ledger.cancelTask(task.id)).toBe(true)
        expect(ledger.cancelTask(task.id)).toBe(false)
    })

    test('recovery marks attempts under cancelled tasks as cancelled', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        const { attempt } = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        ledger.cancelTask(task.id)
        // Simulate a crash/legacy state where the task is cancelled but the attempt
        // was never transitioned (e.g. written by an older version).
        ledger.db.exec("UPDATE attempts SET status = 'delivered' WHERE id = ?", [attempt.id])
        const report = ledger.recover()
        expect(report.cancelled.map((a) => a.id)).toEqual([attempt.id])
        expect(report.redeliver).toEqual([])
        expect(report.reack).toEqual([])
        expect(ledger.getAttempt(attempt.id)?.status).toBe('cancelled')
    })

    // ------------------------------------------------------------- misc errors

    test('unknown ids throw LedgerError', () => {
        expect(() => ledger.addStep('nope', { key: 'a' })).toThrow(/Unknown task/)
        expect(() => ledger.cancelTask('nope')).toThrow(/Unknown task/)
        const task = ledger.createTask()
        expect(() => ledger.acceptStep(task.id, 'nope', 'r')).toThrow(/Unknown step/)
        expect(() => ledger.beginAttempt(task.id, 'nope', 's', 'k')).toThrow(/Unknown step/)
        expect(() => ledger.markConsumed('nope')).toThrow(/Unknown attempt/)
        expect(ledger.getTask('nope')).toBeNull()
        expect(ledger.getStep(task.id, 'nope')).toBeNull()
        expect(ledger.getAttempt('nope')).toBeNull()
    })

    test('acks are idempotent once acked, and consumed→acked is the only ack path', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'a' })
        const { attempt } = ledger.beginAttempt(task.id, 'a', 'sess-1', 'd-1')
        // Cannot ack a merely-delivered attempt.
        expect(ledger.ackAttempt(attempt.id)).toBe(false)
        expect(ledger.markConsumed(attempt.id)).toBe(true)
        expect(ledger.ackAttempt(attempt.id)).toBe(true)
        expect(ledger.ackAttempt(attempt.id)).toBe(true)
        expect(ledger.getAttempt(attempt.id)?.status).toBe('acked')
        // Acked attempts cannot fail afterwards.
        expect(ledger.failAttempt(attempt.id)).toBe(false)
    })
})

test('concurrent workers share reservations and retain accepted results across schema upgrade', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-lease-'))
    const path = join(dir, 'ledger.sqlite')
    const first = new Ledger(path)
    const one = first.createTask()
    first.addStep(one.id, {key:'review'})
    first.db.exec('DROP TABLE routes; PRAGMA user_version=1')
    first.close()
    const worker = new Ledger(path)
    const other = new Ledger(path)
    try {
        expect(worker.getStep(one.id, 'review')?.status).toBe('ready')
        const two = other.createTask()
        other.addStep(two.id, {key:'review'})
        const a = worker.reserve(one.id,'review','session','pi','{}',11,false)
        expect(() => other.reserve(two.id,'review','session','pi','{}',11,false)).toThrow()
        expect(worker.complete(one.id)).toBe(false)
        worker.recordResult(a, 'review', 'independent review')
        expect(other.complete(one.id)).toBe(true)
        expect(worker.cancelTask(one.id)).toBe(false)
        expect(other.getStep(one.id, 'review')?.result).toBe('independent review')
        const b = other.reserve(two.id,'review','session','pi','{}',11,false)
        worker.cancelTask(two.id)
        expect(() => other.recordResult(b,'review','late')).toThrow()
        expect(other.complete(two.id)).toBe(false)
    } finally {
        worker.close()
        other.close()
        rmSync(dir, {recursive:true,force:true})
    }
})

test('only explicitly reconciled non-executions allow a new attempt', () => {
    const ledger = new Ledger(':memory:')
    try {
        const {id} = ledger.createTask()
        ledger.addStep(id,{key:'plan'})
        const run = () => ledger.reserve(id,'plan','s','codex','{}',20,true)
        const first = run()
        expect(ledger.confirmNotRun(id)).toBe(false)
        ledger.noteStop(first.id, 'executor-error-or-unconfirmed')
        expect(run).toThrow('reconciliation')
        expect(ledger.confirmNotRun(id)).toBe(true)
        expect(ledger.confirmNotRun(id)).toBe(false)
        const second = run()
        expect(second.id).not.toBe(first.id)
        expect(ledger.getAttempt(first.id)?.status).toBe('failed')
        ledger.noteStop(second.id, 'model-or-head-mismatch')
        expect(ledger.confirmNotRun(id)).toBe(false)
    } finally { ledger.close() }
})
