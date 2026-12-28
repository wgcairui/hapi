import { openPhone } from './phone'
import { processPhone } from './phoneWorker'
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { dispatch } from './dispatch'
import { intake, invoke } from './runner'
import { sourcePath } from './verify'

const registration = z.object({
    session:z.string().regex(/^[A-Za-z0-9_-]+$/), marker:z.string().regex(/^[A-Z][A-Z0-9-]{2,48}$/),
    directory:z.string().startsWith('/'), head:z.string().regex(/^[a-f0-9]{40}$/),
    source:sourcePath, since:z.number().int().positive(), until:z.number().int().positive()
}).strict()

// One private registration per phone task. The phone cannot select a repository,
// test command or implementation binding. No polling of Hub while disarmed.
export async function poll(home: string, receive = intake, execute = dispatch) {
    const claimed = join(home,'dispatch-claimed.json')
    let path = join(home, 'dispatch-arm.json')
    if (!existsSync(path)) {
        const statusFile = join(home, 'dispatch-status.json')
        if (!existsSync(statusFile) || !existsSync(claimed)) return
        const status = JSON.parse(readFileSync(statusFile,'utf8'))
        if (status.state !== 'waiting-for-capacity' || Date.now() - status.time < 60000) return
        path = claimed
    }
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error('Unsafe registration')
    const arm = registration.parse(JSON.parse(readFileSync(path,'utf8')))
    if (Date.now() >= arm.until || arm.since > Date.now()) return
    const message = await receive(home, arm.session, arm.marker, arm.since)
    const current = lstatSync(path)
    if (current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs || Date.now() >= arm.until) return
    if (path !== claimed) renameSync(path,claimed)
    let task: string | undefined
    let outcome = 'awaiting-acceptance'
    const status = (state: string) => {
        const file = join(home,'dispatch-status.json')
        writeFileSync(file + '.tmp', JSON.stringify({ marker:arm.marker, task, state, time:Date.now() }), {mode:0o600})
        renameSync(file + '.tmp',file)
    }
    status('started')
    try {
        await execute(home,arm.session,message,arm.directory,(base,args,input) => invoke(base,args,input,arm.directory),{source:arm.source,head:arm.head},
            (id, state) => {
                task = id
                if (state !== 'running') outcome = state
                status(state === 'running' ? 'started' : state)
            })
        status(outcome)
    } catch (error) {
        const reason = error instanceof Error ? error.message : ''
        status(reason.startsWith('Waiting for') ? 'waiting-for-capacity' : 'operator-required')
    }
}

if (import.meta.main) {
    process.umask(0o077)
    process.env.HAPI_RESIDENT_OPERATOR = '1'
    const home = join(homedir(), '.hapi-personal')
    const phone = openPhone(home)
    if (phone) {
        const old = phone.store.current(phone.config.session)
        if (old && old.state !== 'queued') {
            phone.store.move(old.id,old.state,'failed','调度器重启，任务中断。请核查，未自动重试。',Date.now())
        }
    }
    for (;;) {
        try {
            if (phone) await processPhone(home, phone)
            await poll(home)
        } catch {
            // A missing message or temporarily unavailable Hub must not consume the registration.
        }
        await Bun.sleep(5000)
    }
}
