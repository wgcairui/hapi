import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Ledger } from './ledger'
import { CostError, taskCost } from './cost'

describe('taskCost', () => {
    let dir: string
    let dbPath: string
    let ledger: Ledger

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'hapi-cost-'))
        dbPath = join(dir, 'ledger.sqlite')
        ledger = new Ledger(dbPath)
    })

    afterEach(() => {
        ledger.close()
        rmSync(dir, { recursive: true, force: true })
    })

    function run(task: string): ReturnType<typeof JSON.parse> {
        return JSON.parse(taskCost(ledger.db, task))
    }

    test('unknown task throws CostError', () => {
        expect(() => taskCost(ledger.db, 'no-such-task')).toThrow(CostError)
    })

    test('task with no attempts reports zero confirmed calls and no quota observations', () => {
        const task = ledger.createTask()
        const report = run(task.id)
        expect(report.confirmedCalls).toBe(0)
        expect(report.callsByPool).toEqual({})
        expect(report.quotaObservations).toEqual([])
        expect(report.status).toBe('running')
        expect(report.elapsedMs).toBeNull()
        expect(report.confirmedCallMs).toBeNull()
    })

    test('counts confirmed calls, per-pool calls, and observed quota changes', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'implement' })
        ledger.addStep(task.id, { key: 'review', deps: ['implement'] })

        const attempt1 = ledger.reserve(task.id, 'implement', 's1', 'pi',
            JSON.stringify({ role: 'implement', remainingPercent: { pi: 80, codex: 90 } }), 100, false)
        ledger.recordResult(attempt1, 'implement', JSON.stringify({ ok: true }))

        const attempt2 = ledger.reserve(task.id, 'review', 's2', 'codex',
            JSON.stringify({ role: 'review', remainingPercent: { pi: 79, codex: 88 } }), 100, false)
        ledger.recordResult(attempt2, 'review', JSON.stringify({ ok: true }))

        const report = run(task.id)
        expect(report.confirmedCalls).toBe(2)
        expect(report.callsByPool).toEqual({ pi: 1, codex: 1 })
        expect(ledger.complete(task.id)).toBe(true)
        expect(run(task.id).status).toBe('completed')

        const quotas = report.quotaObservations as Array<Record<string, unknown>>
        const pi = quotas.find(q => q.pool === 'pi')!
        expect(pi.firstPercent).toBe(80)
        expect(pi.lastPercent).toBe(79)
        expect(pi.observedChangePoints).toBe(1)
        expect(pi.samples).toBe(2)
        const codex = quotas.find(q => q.pool === 'codex')!
        expect(codex.firstPercent).toBe(90)
        expect(codex.lastPercent).toBe(88)
        expect(codex.observedChangePoints).toBe(2)
        expect(codex.samples).toBe(2)
    })

    test('excludes local checks from confirmed model calls', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'implement' })
        const attempt = ledger.beginAttempt(task.id, 'implement', 's1', 'd1')
        ledger.markConsumed(attempt.attempt.id)
        ledger.ackAttempt(attempt.attempt.id)

        const report = run(task.id)
        expect(report.confirmedCalls).toBe(0)
        expect(report.callsByPool).toEqual({})
        expect(report.quotaObservations).toEqual([])
    })

    test('does not count failed, delivered or cancelled attempts', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'implement' })
        ledger.addStep(task.id, { key: 'review' })

        const failed = ledger.beginAttempt(task.id, 'implement', 's1', 'd1')
        ledger.markConsumed(failed.attempt.id)
        ledger.failAttempt(failed.attempt.id)

        const delivered = ledger.beginAttempt(task.id, 'implement', 's1', 'd2')
        ledger.reserve(task.id, 'review', 's1', 'pi', '{}', 100, true)

        const report = run(task.id)
        expect(report.confirmedCalls).toBe(0)
        expect(report.callsByPool).toEqual({})
        expect(report.confirmedCallMs).toBeNull()

        // Cleanup: terminate in-flight attempts so the db closes cleanly.
        ledger.cancelTask(task.id)
        void delivered
    })

    test('reports elapsed time from task creation to last activity', () => {
        const task = ledger.createTask()
        expect(run(task.id).elapsedMs).toBeNull()

        ledger.addStep(task.id, { key: 'implement' })
        const attempt = ledger.beginAttempt(task.id, 'implement', 's1', 'd1')
        expect(run(task.id).elapsedMs).toBeGreaterThanOrEqual(0)
        ledger.markConsumed(attempt.attempt.id)
        ledger.ackAttempt(attempt.attempt.id)

        const report = run(task.id)
        expect(report.elapsedMs).toBeGreaterThanOrEqual(attempt.attempt.updatedAt - task.createdAt)
        expect(report.confirmedCallMs).toBeNull()
    })

    test('ignores malformed decisions and out-of-range quota samples', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'implement' })
        const attempt = ledger.reserve(task.id, 'implement', 's1', 'pi', 'not json', 100, true)
        ledger.recordResult(attempt, 'implement', JSON.stringify({ ok: true }))

        const report = run(task.id)
        expect(report.confirmedCalls).toBe(1)
        expect(report.callsByPool).toEqual({ pi: 1 })
        expect(report.quotaObservations).toEqual([])
    })

    test('single quota sample per pool reports zero observed change', () => {
        const task = ledger.createTask()
        ledger.addStep(task.id, { key: 'implement' })
        const attempt = ledger.reserve(task.id, 'implement', 's1', 'pi',
            JSON.stringify({ remainingPercent: { pi: 42 } }), 100, true)
        ledger.recordResult(attempt, 'implement', JSON.stringify({ ok: true }))

        const [quota] = run(task.id).quotaObservations as Array<Record<string, number>>
        expect(quota.firstPercent).toBe(42)
        expect(quota.lastPercent).toBe(42)
        expect(quota.observedChangePoints).toBe(0)
        expect(quota.samples).toBe(1)
    })

    test('never exposes sensitive fields', () => {
        const task = ledger.createTask({ dedupKey: 'secret-dedup' })
        ledger.addStep(task.id, { key: 'implement', payload: 'secret-payload' })
        const attempt = ledger.reserve(task.id, 'implement', 'session-id-123', 'pi',
            JSON.stringify({ id: 'secret-model', role: 'implement', remainingPercent: { pi: 50 } }), 100, true)
        ledger.recordResult(attempt, 'implement', JSON.stringify({ ok: 'secret-result' }))

        const raw = taskCost(ledger.db, task.id)
        for (const secret of ['secret-dedup', 'secret-payload', 'session-id-123', 'secret-model', 'secret-result', attempt.id]) {
            expect(raw).not.toContain(secret)
        }
    })
})