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

  const PROMPTS = [
    'GIT_ASKPASS',
    'SSH_ASKPASS',
    'SSH_ASKPASS_REQUIRE',
    'GIT_TERMINAL_PROMPT',
    'GCM_INTERACTIVE',
  ]

  it.each([
    {
      name: 'an ordinary command keeps the askpass variables and gets no prompt variable',
      options: {},
      seen: { GIT_ASKPASS: 'ask', SSH_ASKPASS: 'ask', SSH_ASKPASS_REQUIRE: 'force' },
    },
    {
      name: 'an unattended command gets the prompt variables and no askpass variable',
      options: { unattended: true },
      seen: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    },
  ])('$name', async ({ options, seen }) => {
    for (const key of Object.keys(process.env))
      if (PROMPTS.includes(key.toUpperCase())) delete process.env[key]
    Object.assign(process.env, {
      GIT_ASKPASS: 'ask',
      SSH_ASKPASS: 'ask',
      SSH_ASKPASS_REQUIRE: 'force',
    })
    const result = await realExec(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      options,
    )
    const child = Object.entries(JSON.parse(result.stdout) as Record<string, string>)
    // Windows ignores case in variable names.
    const prompts = child
      .map(([key, value]) => [key.toUpperCase(), value] as const)
      .filter(([key]) => PROMPTS.includes(key))
    expect(Object.fromEntries(prompts)).toEqual(seen)
  })
})

describe('realExec time limit', () => {
  const STOPPED = 'The runner stopped this command: it did not finish within 1 s.'
  const FOREVER = 'setInterval(() => {}, 1000)'

  it.each([
    { name: 'a silent child reports only the stop line', script: FOREVER, stderr: STOPPED },
    {
      name: 'what a stopped child wrote comes before the stop line',
      script: `process.stderr.write('partial'); ${FOREVER}`,
      stderr: `partial\n${STOPPED}`,
    },
  ])('$name', async ({ script, stderr }) => {
    const result = await realExec(process.execPath, ['-e', script], { timeoutMs: 1000 })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toBe(stderr)
  })

  it('adds no stop line to a command that ends by itself', async () => {
    const result = await realExec(process.execPath, ['-e', 'process.exit(1)'], {
      timeoutMs: 30_000,
    })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Command failed')
    expect(result.stderr).not.toContain('The runner stopped')
  })
})
