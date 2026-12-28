import { expect, test } from 'bun:test'
import { autoApprove, parsePhone } from './phonePolicy'

test('派单解析项目、模块与多行正文', () => {
    const command = parsePhone('派单 hapi web 修复登录超时\n第二行说明\n第三行')
    expect(command).toEqual({ kind: 'create', project: 'hapi', module: 'web', question: '修复登录超时\n第二行说明\n第三行' })
})

test('派单单行正文与边界长度', () => {
    expect(parsePhone('派单 a b hi')).toEqual({ kind: 'create', project: 'a', module: 'b', question: 'hi' })
    const long = '派单 a b ' + 'x'.repeat(3000)
    expect(parsePhone(long).kind).toBe('create')
    expect(() => parsePhone(long + 'x')).toThrow('1-3000')
    expect(() => parsePhone('派单 a b ')).toThrow()
})

test('别名规则', () => {
    expect(parsePhone('派单 a1-b2 c3 修复它 now')).toEqual({ kind: 'create', project: 'a1-b2', module: 'c3', question: '修复它 now' })
    expect(() => parsePhone('派单 -bad b x')).toThrow('非法别名')
    expect(() => parsePhone('派单 Bad b x')).toThrow('非法别名')
    expect(() => parsePhone(`派单 ${'a'.repeat(33)} b x`)).toThrow('非法别名')
    expect(parsePhone(`派单 ${'a'.repeat(32)} b x`)).toEqual({ kind: 'create', project: 'a'.repeat(32), module: 'b', question: 'x' })
})

test('批准/拒绝/验收解析 8 位十六进制码', () => {
    expect(parsePhone('批准 deadbeef')).toEqual({ kind: 'approve', code: 'deadbeef' })
    expect(parsePhone('拒绝 0123abcd')).toEqual({ kind: 'deny', code: '0123abcd' })
    expect(parsePhone('验收 abcdef01')).toEqual({ kind: 'accept', code: 'abcdef01' })
    expect(() => parsePhone('批准 DEADBEEF')).toThrow()
    expect(() => parsePhone('批准 deadbeef1')).toThrow()
    expect(() => parsePhone('批准 short')).toThrow()
    expect(() => parsePhone('批准')).toThrow()
})

test('状态与非法命令', () => {
    expect(parsePhone('状态')).toEqual({ kind: 'status' })
    expect(parsePhone('  状态  ')).toEqual({ kind: 'status' })
    expect(() => parsePhone('')).toThrow()
    expect(() => parsePhone('派单')).toThrow()
    expect(() => parsePhone('派单 a b')).toThrow()
    expect(() => parsePhone('派单 hapi budget')).toThrow()
    expect(() => parsePhone('帮我修复')).toThrow()
    expect(() => parsePhone('状态 now')).toThrow()
})

test('继续命令解析决策请求参数', () => {
    expect(parsePhone('继续 abcd1234 flash')).toEqual({ kind: 'continue', code: 'abcd1234', model: 'flash', note: '' })
    expect(parsePhone('继续 abcd1234 5.4 使用5.4处理'))
        .toEqual({ kind: 'continue', code: 'abcd1234', model: '5.4', note: '使用5.4处理' })
    expect(() => parsePhone('继续 abcd1234 gpt')).toThrow()
    expect(() => parsePhone('继续 abcd1234')).toThrow()
    expect(() => parsePhone('继续 abcd123 flash')).toThrow()
    expect(() => parsePhone('继续 ABCD1234 flash')).toThrow()
    expect(() => parsePhone('继续 abcd1234 flash ' + 'x'.repeat(501))).toThrow('500')
    expect(parsePhone('继续 abcd1234 flash ' + 'x'.repeat(500)).kind).toBe('continue')
})

test('autoApprove 仅严格匹配可信的角色绑定', () => {
    expect(autoApprove(true, 'plan', 'codex/openai/gpt-6-astra')).toBe(true)
    expect(autoApprove(true, 'review', 'codex/openai/gpt-6-luna')).toBe(true)
    expect(autoApprove(false, 'plan', 'codex/openai/gpt-6-astra')).toBe(false)
    expect(autoApprove(true, 'plan', 'codex/openai/gpt-6-luna')).toBe(false)
    expect(autoApprove(true, 'review', 'codex/openai/gpt-6-astra')).toBe(false)
    expect(autoApprove(true, 'implement', 'codex/openai/gpt-6-astra')).toBe(false)
    expect(autoApprove(true, 'plan', 'codex/openai/gpt-6-astra-x')).toBe(false)
    expect(autoApprove(true, 'Plan', 'codex/openai/gpt-6-astra')).toBe(false)
})
