import { execFileSync } from 'node:child_process'
import type { CommandDefinition } from './types'
import { catalog, resolveBinding, type HarnessRole } from '@/modules/harness/catalog'
import { quota } from '@/modules/harness/quota'
import { runLocal } from '@/modules/harness/run'

import { requestOperator } from '@/modules/harness/operator'

// A resident worker has no tty. Keep approval separate from stdin in both modes.
async function confirm(challenge: string) {
    if (process.env.HAPI_RESIDENT_OPERATOR === '1') {
        return JSON.parse(await requestOperator(challenge)).task
    }
    try {
        // Fixed script only. The prompt travels over stdin, never argv, and is displayed only on the tty.
        return execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', [
            'cat > /dev/tty || exit 1',
            'printf "Approve this task within 60s by entering its task UUID: " > /dev/tty',
            'IFS= read -r -t 60 answer < /dev/tty || exit 1',
            'printf "%s" "$answer"'
        ].join('\n')], { input: challenge + '\n', encoding: 'utf8', env: { PATH: '/bin:/usr/bin' },
            stdio: 'pipe', timeout: 61_000 }).trim()
    } catch {
        throw new Error('Local operator required or approval window expired')
    }
}

async function execute(args: string[]) {
    const [action, role, value, override] = args
    if (args.length === 1 && action === 'models') return catalog()
    if (args.length === 1 && action === 'quota') return quota()
    if (action === 'resolve' && role && args.length <= 3) return resolveBinding(await catalog(), role as HarnessRole, value)
    if (action === 'run' && role && value && args.length <= 4 && !process.stdin.isTTY) {
        let prompt = ''
        process.stdin.setEncoding('utf8')
        for await (const chunk of process.stdin) {
            prompt += chunk
            if (prompt.length > 200_000) throw new Error('Prompt too long')
        }
        if (!prompt.trim()) throw new Error('Empty prompt')
        return runLocal(resolveBinding(await catalog(), role as HarnessRole, override), value, prompt, confirm)
    }
    throw new Error('Usage: hapi harness models | quota | resolve ROLE [BINDING] | run ROLE HEAD [BINDING] < prompt')
}

export const harnessCommand: CommandDefinition = {
    name: 'harness', requiresRuntimeAssets: false,
    async run({commandArgs}) {
        try {
            console.log(JSON.stringify(await execute(commandArgs)))
        } catch (error) {
            const message = error instanceof Error ? error.message : ''
            const safe = /^(Usage: hapi harness|No isolation policy|Local operator required|Model mismatch|Model response unavailable|Workspace changed|ChatGPT sign-in required|Coding Plan not configured|attempt does not match|approval window|Empty prompt|Prompt too long)/
            const reason = /catalog|binding|harness role/i.test(message) ? 'Invalid role or unavailable model binding' :
                safe.test(message) ? message : 'Harness unavailable. Check repository, credentials and executor.'
            console.error(JSON.stringify({error: reason}))
            process.exitCode = 1
        }
    }
}
