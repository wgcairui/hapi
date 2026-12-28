const ALIAS = /^[a-z][a-z0-9-]{0,31}$/

export type PhoneCommand =
    | { kind: 'create'; project: string; module: string; question: string }
    | { kind: 'approve'; code: string }
    | { kind: 'continue'; code: string; model: 'flash' | '5.4'; note: string }
    | { kind: 'deny'; code: string }
    | { kind: 'accept'; code: string }
    | { kind: 'status' }

function alias(raw: string): string {
    if (!ALIAS.test(raw)) throw new Error(`非法别名: ${raw}`)
    return raw
}

export function parsePhone(text: string): PhoneCommand {
    const input = text.trim()

    const create = input.match(/^派单\s+([\S]+)\s+([\S]+)\s+([\s\S]+)$/)
    if (create) {
        const project = alias(create[1]!)
        const module = alias(create[2]!)
        const question = create[3]!.trim()
        if (question.length < 1 || question.length > 3000) throw new Error('任务正文需为 1-3000 字符')
        return { kind: 'create', project, module, question }
    }
    const action = input.match(/^(批准|拒绝|验收)\s+([0-9a-f]{8})$/)
    if (action) {
        const kind = action[1] === '批准' ? 'approve' : action[1] === '拒绝' ? 'deny' : 'accept'
        return { kind, code: action[2]! }
    }
    const next = input.match(/^继续\s+([0-9a-f]{8})\s+(flash|5\.4)(?:\s+([\s\S]+))?$/)
    if (next) {
        const note = (next[3] ?? '').trim()
        if (note.length > 500) throw new Error('补充说明需不超过 500 字符')
        return { kind: 'continue', code: next[1]!, model: next[2] as 'flash' | '5.4', note }
    }
    if (input === '状态') return { kind: 'status' }
    throw new Error('无法识别的手机命令')
}

export function autoApprove(trusted: boolean, role: string, binding: string): boolean {
    if (trusted !== true) return false
    if (role === 'plan') return binding === 'codex/openai/gpt-6-astra'
    if (role === 'review') return binding === 'codex/openai/gpt-6-luna'
    return false
}
