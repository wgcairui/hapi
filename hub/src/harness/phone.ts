import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { parsePhone } from './phonePolicy'
import { PhoneStore, DECISION_PREFIX, type PhoneJob } from './phoneStore'
import { sourcePath } from './verify'

const configSchema = z.object({
    session: z.string().min(1),
    projects: z.array(z.object({
        project: z.string(), module: z.string(), directory: z.string().startsWith('/'),
        source: sourcePath, trusted: z.boolean().default(false)
    }).strict())
}).strict()
export type PhoneConfig = z.infer<typeof configSchema>

export function openPhone(home: string) {
    const path = join(home, 'phone.json')
    if (!existsSync(path)) return
    for (const file of [home, path]) {
        const stat = lstatSync(file)
        if (stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.isSymbolicLink()) throw new Error('Unsafe phone configuration')
    }
    const config = configSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    const db = new Database(join(home, 'phone.sqlite'), { create: true })
    db.run('PRAGMA busy_timeout=3000')
    return { config, store: new PhoneStore(db), db }
}

export function describe(job: PhoneJob | null) {
    if (!job) return '暂无任务。发送「派单 项目 模块 任务描述」'
    const title = '调度 ' + job.id.slice(0,8) + ' · '
    switch (job.state) {
        case 'waiting':
            if (job.detail.startsWith(DECISION_PREFIX)) {
                return title + job.detail + '\n5 分钟内回复「继续 ' + job.code + ' flash或5.4 补充说明（可选，最多500字符）」或「拒绝 ' + job.code + '」'
            }
            return title + job.detail + '\n5 分钟内回复「批准 ' + job.code + '」或「拒绝 ' + job.code + '」'
        case 'review': return title + job.detail + '\n5 分钟内回复「验收 ' + job.code + '」以完成任务（不提交代码）'
        case 'denied': return title + '已拒绝，停止执行'
        case 'queued': return title + '已排队'
        case 'accepting': return title + '正在核对验收记录'
        case 'approved': return title + '已批准本次操作'
        default: return title + job.detail
    }
}

export function receivePhone(config: PhoneConfig, store: PhoneStore, text: string, localId: string) {
    const { session } = config
    try {
        const cmd = parsePhone(text)
        if (cmd.kind === 'create') {
            if (!localId || !config.projects.some(p => p.project === cmd.project && p.module === cmd.module)) return '项目或模块未登记，或缺少消息编号'
            store.create(session, localId, JSON.stringify(cmd), Date.now())
        } else if (cmd.kind === 'continue') {
            if (!store.decideContinue(session, cmd.code, cmd.model, cmd.note, Date.now())) {
                return '操作未生效，请发送「状态」核对当前请求'
            }
        } else if (cmd.kind !== 'status' && !store.decide(session, cmd.code, cmd.kind, Date.now())) {
            return '操作未生效，请发送「状态」核对当前请求'
        }
        return describe(store.current(session))
    } catch {
        return '无法执行命令。请先发送「状态」，同一时间只能运行一项任务。'
    }
}
