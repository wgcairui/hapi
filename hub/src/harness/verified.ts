import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { Escalation } from './escalation'
import { checkedFile, sourcePath, verificationDigest, verify } from './verify'
import type { Ledger } from './ledger'

type Result = { effective: string, reply: string, cwd?: string }
type Run = (role: string, prompt: string, trigger: string, key: string) => Promise<Result>

export async function verifiedTask(ledger: Ledger, task: string, session: string, head: string,
    source: string, question: string, run: Run) {
    sourcePath.parse(source)
    const suite = source.replace(/\.ts$/, '.test.ts')
    const policy = new Escalation(ledger.db)
    ledger.addStep(task, {key:'verified'})
    const red = await run('implement', [
        '测试先行。只改 ' + suite + '，在文件末尾追加一个独立的 bun:test 回归测试，必须用 edit 精确匹配末尾几行并原样保留再追加，禁止用 write 重写全文。',
        '读 ' + source + ' 确认现状，但本轮不要修改实现。验证由调度器执行。', question, '本次仅追加测试。禁止修改实现或创建文件。'
    ].join('\n'), 'regression-first', 'regression')
    if (!red.cwd) throw new Error('Missing test checkout')
    let tests = checkedFile(red.cwd, head, suite)
    const original = join(red.cwd, source)
    if (realpathSync(original) !== original) throw new Error('Unexpected source path')
    const before = readFileSync(original, 'utf8')

    // Each verification is a new process in a fresh directory. Replays use the stored
    // observation instead of incrementing the strike count or consulting twice.
    function check(number: number, code: string, diff: string) {
        const key = 'check-' + number
        const dep = number === 1 ? 'regression' : number === 2 ? 'check-1'
            : number === 3 ? 'implement' : number === 4 ? 'implement-rework'
            : number === 5 ? 'regression-rework' : null
        if (!dep) throw new Error('Unexpected check number')
        const step = ledger.addStep(task, { key, deps: [dep] })
        const digest = verificationDigest(tests.text, code)
        if (step.status === 'accepted') {
            const saved = JSON.parse(step.result!) as ReturnType<typeof observe>
            if (saved.digest !== digest) throw new Error('Verification inputs changed')
            return saved
        }
        const {attempt, deduplicated} = ledger.beginAttempt(task, key, session, step.id)
        if (deduplicated) throw new Error('Unconfirmed verification')
        const result = verify(source, code, tests.text)
        function observe() {
            const decision = policy.observe({task, attempt:attempt.id, check:suite,
                kind:result.passed ? 'pass' : 'fail', evidence:result.evidence, diff, question})
            const record = { digest, ...result, ...decision, attempt: attempt.id }
            ledger.recordResult(attempt, key, JSON.stringify(record))
            return record
        }
        return ledger.db.transaction(observe).immediate()
    }
    const first = check(1, before, tests.diff)
    if (first.action !== 'retry') throw new Error('No reproducible regression')
    const second = check(2, before, tests.diff)
    if (second.action !== 'consult' || !second.handoff || first.failure !== second.failure) {
        throw new Error('Inconsistent failure; operator required')
    }
    const plan = await run('plan', '仅给出简短方案，不超过 150 字。相同回归测试在两个隔离目录均失败。请给出最小修复方案及边界，不执行工具。\n' +
        second.handoff + '\n两次验证的末尾：\n' + first.evidence.slice(-1100) + '\n' + second.evidence.slice(-1100), 'two-failed-checks', 'plan')
    const scope = '本次批准范围仅为 ' + source + '。测试已经在另一个工作树完成，由调度器自动合并验证。即使当前副本没有该测试，也绝对禁止复制、追加测试或创建文件。只改实现。'
    const fixed = await run('implement', [
        '只修改 ' + source + '。在全新基线上完成完整修复。禁止新增任何文件、脚本或修改测试，原始验证输出由调度器运行测试后提供，无需自行运行或申请命令权限。',
        question, '失败证据及测试差异：', second.handoff, second.evidence.slice(-1100), '专家建议：', plan.reply, scope
    ].join('\n'), 'expert-handoff', 'implement')
    if (!fixed.cwd || fixed.effective !== red.effective) throw new Error('Implementation binding changed')
    const code = checkedFile(fixed.cwd, head, source)
    const third = check(3, code.text, code.diff)
    if (!third.passed || third.action !== 'review') throw new Error('Attempt limit; operator decision required')
    const context = '本次为只读差异审查，无需访问本地仓库。以下为调度器从提交 ' + head +
        ' 的隔离工作树采集的实际 git diff 和沙箱 bun test ' + suite + ' 输出。请基于这些证据审查，不要求执行者自行运行命令。'
    const review = await run('review', [
        context,
        '独立审查以下变更与验证证据。按流程必须追加回归测试，任务中的实现范围约束仅针对源文件。只有符合要求且无阻塞问题才在首行单独写 APPROVE，否则首行单独写 BLOCK，下一行说明原因。若必须修改新增测试，第二行开头必须写 TEST: 并说明问题。其他意见不要写此标记。',
        question, tests.diff, code.diff, third.evidence
    ].join('\n'), 'verified-diff', 'review')
    // Independent review: APPROVE accepts. A first-line BLOCK that carries a real
    // reason (content beyond the BLOCK line) grants exactly one rework round with
    // the actual reason and the previous round's diff; any other BLOCK — bare
    // first-line BLOCK, non-APPROVE verdict, or a second BLOCK after rework —
    // stops for operator decision.
    const firstLine = (reply: string) => reply.trim().split(/\r?\n/)[0]?.trim() ?? ''
    const blockReason = (reply: string) => {
        const lines = reply.trim().split(/\r?\n/)
        return lines[0]?.trim() === 'BLOCK' ? lines.slice(1).join('\n').trim() : null
    }
    let evidence = third, verdict = review
    let testKey = 'regression', implementKey = 'implement', checkKey = 'check-3', reviewKey = 'review'
    if (review.effective === fixed.effective) throw new Error('Independent review requires operator')
    const reason = blockReason(review.reply)
    if (reason !== null) {
        if (reason === '') throw new Error('Independent review requires operator')
        // A bad assertion can make the correct fix fail. Only replace the new
        // tests, in a fresh checkout with separate approval and a new red check.
        if (/^TEST[:：]/.test(reason)) {
            testKey = 'regression-rework'
            const corrected = await run('implement', [
                '测试先行。只改 ' + suite + '。这是新副本，用 edit 在末尾追加纠正后的回归测试。保留原文件全部字节，禁止改实现。',
                question, '独立审查意见：', reason, '上轮新增测试差异，纠正错误并保留有效覆盖：', tests.diff
            ].join('\n'), 'review-tests', testKey)
            if (!corrected.cwd || corrected.effective !== red.effective) throw new Error('Implementation binding changed')
            tests = checkedFile(corrected.cwd, head, suite)
            if (check(5, before, tests.diff).passed) throw new Error('No reproducible regression')
        }
        const reworked = await run('implement', [
            '只修改 ' + source + '。在全新基线上完成完整修复。禁止新增任何文件、脚本或修改测试，原始验证输出由调度器运行测试后提供，无需自行运行或申请命令权限。',
            question, '独立审查 BLOCK，理由：', reason, '当前测试差异：', tests.diff, '前一轮实现差异：', code.diff, scope
        ].join('\n'), 'review-blocked', 'implement-rework')
        if (!reworked.cwd || reworked.effective !== fixed.effective) throw new Error('Implementation binding changed')
        const reworkCode = checkedFile(reworked.cwd, head, source)
        evidence = check(4, reworkCode.text, reworkCode.diff)
        if (!evidence.passed || evidence.action !== 'review') throw new Error('Attempt limit; operator decision required')
        verdict = await run('review', [
            context, '上次阻塞意见：', reason,
            '独立审查以下变更与验证证据。按流程必须追加回归测试，任务中的实现范围约束仅针对源文件。只有符合要求且无阻塞问题才在首行单独写 APPROVE，否则首行写 BLOCK 并说明原因。',
            question, tests.diff, reworkCode.diff, evidence.evidence
        ].join('\n'), 'verified-diff', 'review-rework')
        if (verdict.effective === reworked.effective || firstLine(verdict.reply) !== 'APPROVE') {
            throw new Error('Independent review requires operator')
        }
        implementKey = 'implement-rework'
        checkKey = 'check-4'
        reviewKey = 'review-rework'
    } else if (firstLine(review.reply) !== 'APPROVE') {
        throw new Error('Independent review requires operator')
    }
    if (!ledger.acceptStep(task, 'verified', JSON.stringify({
        check: evidence.attempt, reviewer: verdict.effective, testKey, implementKey, checkKey, reviewKey
    }))) {
        throw new Error('Cancelled')
    }
}
