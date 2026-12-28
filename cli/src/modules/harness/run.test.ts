import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPiResult, sandboxArgs, runLocal, isTimeout, worktreeClean } from './run'
import type { ResolvedBinding } from './catalog'

const binding: ResolvedBinding = {
    role:'implement', executor:'pi', provider:'zai-coding-cn', id:'glm-5.3-flash',
    requested:'pi/zai-coding-cn/glm-5.3-flash'
}

describe('isolated harness', () => {
    it('checks the actual provider and model, including intermediate steps', () => {
        const event = (provider: string, model: string) => JSON.stringify({
            type:'message_end', message:{role:'assistant', provider, model, stopReason:'stop', content:[{type:'text',text:'done'}]}
        })
        const ok = event(binding.provider, binding.id)
        expect(readPiResult(ok, binding)).toBe('done')
        expect(() => readPiResult(event('another',binding.id),binding)).toThrow('mismatch')
        expect(() => readPiResult(event(binding.provider,'other')+'\n'+ok,binding)).toThrow('mismatch')
        expect(() => readPiResult('',binding)).toThrow('unavailable')
    })

    it('does not elevate an implementation binding to an unrestricted Codex run', async () => {
        await expect(runLocal({...binding,executor:'codex',provider:'openai'},'v1','go',async ()=>'')).rejects.toThrow()
    })

    it('only treats a confirmed kill-on-timeout as a timeout', () => {
        const timedOut = Object.assign(new Error('spawn timed out'), {killed: true, signal: 'SIGTERM'})
        expect(isTimeout(timedOut)).toBe(true)
        for (const err of [
            Object.assign(new Error('killed for another reason'), {killed: true, signal: 'SIGKILL'}),
            Object.assign(new Error('exited nonzero'), {killed: false, signal: null, code: 1}),
            new Error('Isolated executor failed'),
            'timeout',
            undefined
        ]) expect(isTimeout(err)).toBe(false)
    })

    it('reports a worktree as clean only when tracked, untracked and HEAD are untouched', async () => {
        const repo = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-timeout-')))
        try {
            const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], {stdio: 'pipe'})
            git('init', '-q')
            git('config', 'user.email', 'test@example.com')
            git('config', 'user.name', 'test')
            writeFileSync(join(repo, 'file'), 'one')
            git('add', 'file')
            git('commit', '-q', '-m', 'init')
            const head = git('rev-parse', 'HEAD').toString().trim()

            expect(await worktreeClean(repo, head)).toBe(true)
            // non-git directory is never clean
            const plain = mkdtempSync(join(tmpdir(), 'hapi-timeout-plain-'))
            try { expect(await worktreeClean(plain, head)).toBe(false) } finally { rmSync(plain, {recursive: true, force: true}) }

            writeFileSync(join(repo, 'file'), 'two')
            expect(await worktreeClean(repo, head)).toBe(false)
            git('checkout', '-q', '--', 'file')
            expect(await worktreeClean(repo, head)).toBe(true)

            writeFileSync(join(repo, 'untracked'), 'new')
            expect(await worktreeClean(repo, head)).toBe(false)
            rmSync(join(repo, 'untracked'))
            expect(await worktreeClean(repo, head)).toBe(true)

            writeFileSync(join(repo, 'staged'), 'staged')
            git('add', 'staged')
            expect(await worktreeClean(repo, head)).toBe(false)
            git('reset', '-q')
            rmSync(join(repo, 'staged'))

            git('commit', '-q', '--allow-empty', '-m', 'next')
            const next = git('rev-parse', 'HEAD').toString().trim()
            expect(next).not.toBe(head)
            expect(await worktreeClean(repo, head)).toBe(false)
            expect(await worktreeClean(repo, next)).toBe(true)
        } finally {
            rmSync(repo, {recursive: true, force: true})
        }
    })

    it.skipIf(process.platform !== 'darwin')('enforces filesystem boundaries in child processes and across symlinks', () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-seatbelt-')))
        try {
            const root = join(base,'repo')
            const state = join(base,'state')
            mkdirSync(root)
            mkdirSync(state)
            const outside = join(base,'outside')
            writeFileSync(outside,'private')
            writeFileSync(join(root,'.git'),'gitdir')
            symlinkSync(outside, join(root,'link'))
            const run = (write: boolean, cmd: string) => execFileSync('/usr/bin/sandbox-exec',
                [...sandboxArgs(root,state,write), '/bin/sh','-c',cmd], {cwd:root,stdio:'pipe'})
            expect(() => run(false,'echo test > file')).toThrow()
            run(true,'echo test > file')
            for (const write of [true,false]) {
                expect(() => run(write,'cat link')).toThrow()
                expect(() => run(write,'echo no > link')).toThrow()
                expect(() => run(write,'echo no > .git')).toThrow()
                expect(() => run(write,'/bin/sh -c "echo no > ../outside"')).toThrow()
            }
            expect(readFileSync(outside,'utf8')).toBe('private')
        } finally {
            rmSync(base,{recursive:true,force:true})
        }
    })
})
