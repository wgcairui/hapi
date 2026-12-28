import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'

// Only standalone, already tracked Bun modules. No user-supplied test commands.
export const sourcePath = z.string().regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.ts$/)

function git(root: string, ...args: string[]) {
    return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    })
}

export function checkedFile(root: string, head: string, allowed: string) {
    const file = join(root, allowed)
    if (git(root,'rev-parse','HEAD').trim() !== head ||
        git(root,'diff','--name-only','HEAD').trim() !== allowed ||
        git(root,'ls-files','--others','--exclude-standard').trim() ||
        realpathSync(file) !== file || !lstatSync(file).isFile() || lstatSync(file).size > 128000) {
        throw new Error('Review worktree manually')
    }
    const text = readFileSync(file, 'utf8')
    if (allowed.endsWith('.test.ts')) {
        const original = git(root, 'show', head + ':' + allowed)
        if (!text.startsWith(original) || !text.slice(original.length).trim()) {
            throw new Error('Existing tests changed')
        }
    }
    const diff = git(root,'diff','--no-ext-diff','--no-textconv','HEAD','--',allowed)
    if (!diff || diff.length > 30000) throw new Error('Diff requires manual review')
    return { text, diff }
}

// A checkout is mutable between a check, a restart and a phone decision.
export function verificationDigest(tests: string, source: string) {
    return createHash('sha256').update(JSON.stringify([tests, source])).digest('hex')
}

export function verify(source: string, implementation: string, test: string) {
    const name = basename(sourcePath.parse(source))
    const suite = name.replace(/\.ts$/, '.test.ts')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-check-')))
    try {
        writeFileSync(join(root, name), implementation)
        writeFileSync(join(root, suite), test)
        const bun = realpathSync(process.execPath)
        const profile = `(version 1)
(allow default)
(deny network* process-fork file-write*)
(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private") (subpath "/opt"))
(allow file-read-data (subpath (param "ROOT")) (literal (param "BUN")))
(allow file-write* (literal "/dev/null"))`
        const result = spawnSync('/usr/bin/sandbox-exec', [
            '-D', 'ROOT=' + root, '-D', 'BUN=' + bun, '-p', profile, bun, 'test', './' + suite
        ], { cwd: root, env: { HOME: root }, encoding: 'utf8', timeout: 20000, maxBuffer: 128000, killSignal: 'SIGKILL' })
        const output = result.stderr + result.stdout
        const failure = /^\(fail\) (.+?)(?: \[[\d.]+ms\])?$/m.exec(output)?.[1]
        const passed = result.status === 0 && /^\s*[1-9]\d* pass$/m.test(output) && /^\s*0 fail$/m.test(output)
        if (!passed && (result.status !== 1 || !failure)) throw new Error('Verification infrastructure requires operator')
        return { passed, failure, evidence: output.replaceAll(root, '<check>').slice(-4000) }
    } finally {
        rmSync(root, {recursive:true, force:true})
    }
}
