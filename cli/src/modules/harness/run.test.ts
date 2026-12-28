import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPiResult, sandboxArgs, runLocal } from './run'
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
