import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LONG_PROOF_FORM } from '../../src/phases/agents.js'

const LAST_LINE = 'LAST_LINE_OF_THE_OUTPUT'
const COMMAND = `sh -c 'head -c 80000 /dev/zero | tr "\\0" x; echo; echo ${LAST_LINE}; exit 3'`

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the long-proof form', () => {
  it('keeps the exit code and the end of a long output, and removes its temporary file', () => {
    dir = mkdtempSync(join(tmpdir(), 'long-proof-'))
    const form = LONG_PROOF_FORM.replace('<command>', COMMAND)
    const r = spawnSync('sh', ['-c', form], {
      env: { ...process.env, TMPDIR: dir },
      encoding: 'utf8',
    })
    expect(r.status).toBe(3)
    expect(r.stdout.length).toBeLessThanOrEqual(8000)
    expect(r.stdout.trimEnd().endsWith(LAST_LINE)).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })
})
