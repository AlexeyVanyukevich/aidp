import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { realExec } from '../../src/exec.js'

describe('realExec environment', () => {
  const saved = { ...process.env }
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })

  it("gives the command the cleaned environment, without npm's PATH entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidp-exec-'))
    try {
      Object.assign(process.env, {
        RUNNER_KEY: 'k',
        npm_lifecycle_event: 'daemon',
        npm_config_probe: 'x',
        INIT_CWD: '/somewhere',
        PATH: `${join(dir, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`,
      })
      const result = await realExec('sh', ['-c', 'env'])
      const out = result.stdout.split('\n')
      for (const name of ['RUNNER_KEY=', 'npm_', 'INIT_CWD=']) {
        expect(out.some((line) => line.startsWith(name))).toBe(false)
      }
      const path = out.find((line) => line.startsWith('PATH='))
      expect(path).toBeDefined()
      expect(path).not.toContain(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
