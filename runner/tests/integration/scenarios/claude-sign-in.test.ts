import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scriptProgram } from '../../fake/programs.js'
import {
  ASK,
  FAKE_CLAUDE,
  PLAN,
  RUNNER_KEY,
  answer,
  api,
  approvedTask,
  base,
  askCheck,
  backlogTask,
  builds,
  db,
  eventsOf,
  fleet,
  helpsOf,
  isolatedEnv,
  report,
  runs,
  serverLog,
  task,
  until,
  useAccount,
  useScenarioBoard,
} from './harness.js'
import { BoardApi } from '../../../src/api.js'
import { IGNORED_TOKEN_LINE } from '../../../src/daemon.js'

useScenarioBoard(import.meta.filename, { captureServerLog: true })

const WORK = 'distinct-work-token-7f3a'
const HOME = 'distinct-home-token-91bc'

const DELIVERY = () => ({
  planner: [[{ tool: 'save_plan', args: PLAN }]],
  builder: [builds('export const delays = [1, 2, 4]\n')],
  verifier: [[report('pass')]],
})

/** A `claude` that writes the environment it was started with, then is the fake one. */
function recordingClaude() {
  const dir = mkdtempSync(join(tmpdir(), 'sign-in-claude-'))
  const seen = join(dir, 'seen.jsonl')
  writeFileSync(seen, '')
  const bin = scriptProgram(
    dir,
    'claude',
    `import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
if (!args.includes('--version')) appendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env) + '\\n')
const child = spawn(${JSON.stringify(FAKE_CLAUDE)}, args, { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 1))
`,
  )
  const envs = () =>
    readFileSync(seen, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, string | undefined>)
  return { bin, envs }
}

const GIVEN: Record<string, string> = {
  ANTHROPIC_API_KEY: 'runner-api-key',
  CLAUDE_CODE_OAUTH_TOKEN: 'runner-oauth-token',
  BOARD_CLAUDE_TOKEN: 'runner-board-token',
}
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const [name, value] of Object.entries(GIVEN)) {
    saved[name] = process.env[name]
    process.env[name] = value
  }
})
afterEach(() => {
  for (const name of Object.keys(GIVEN))
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  vi.restoreAllMocks()
})

const daemonOf = (f: ReturnType<typeof fleet>, claude: string, claudeToken?: string) =>
  f.daemonWith(
    { CLAUDE_BIN: claude },
    { env: isolatedEnv(), ...(claudeToken === undefined ? {} : { claudeToken }) },
  )

describe('AC8: what a Claude process is signed in with', () => {
  it('gives an account project its token alone, and a test command nothing', async () => {
    await useAccount('Work', WORK)
    const out = join(mkdtempSync(join(tmpdir(), 'sign-in-env-')), 'test-env.txt')
    await db
      .updateTable('project_test_commands')
      .set({ command: `env > '${out}'; test -f src/retry.ts` })
      .execute()
    const claude = recordingClaude()
    await approvedTask()
    const f = fleet(DELIVERY())
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('review')
    const seen = claude.envs()
    expect(seen.length).toBeGreaterThan(0)
    for (const env of seen) {
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK)
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
      expect(env.BOARD_CLAUDE_TOKEN).toBeUndefined()
    }
    const commandEnv = readFileSync(out, 'utf8')
    expect(commandEnv).not.toContain(WORK)
    expect(commandEnv).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
  })

  it('leaves a machine project the runner’s own environment', async () => {
    const claude = recordingClaude()
    await approvedTask()
    const f = fleet(DELIVERY())
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('review')
    for (const env of claude.envs()) {
      expect(env.ANTHROPIC_API_KEY).toBe('runner-api-key')
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('runner-oauth-token')
      expect(env.BOARD_CLAUDE_TOKEN).toBeUndefined()
    }
  })
})

describe('AC9: a sign-in that cannot be settled starts nothing', () => {
  const NOT_CHOSEN = 'Claude sign-in is not chosen for PAY. Choose how Claude signs in on the'

  it('blocks a run of a project with nothing chosen, naming where to choose', async () => {
    await db.updateTable('projects').set({ claude_signin: null }).execute()
    const claude = recordingClaude()
    const taskId = await approvedTask()
    const f = fleet(DELIVERY())
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('released')
    expect(claude.envs()).toEqual([])
    expect((await task(taskId)).block).toMatchObject({
      cause: 'step_failed',
      command: 'Claude sign-in',
    })
    const errors = JSON.stringify((await eventsOf('error')).map((e) => e.payload))
    expect(errors).toContain(NOT_CHOSEN)
  })

  it('fails a title run of that project with the sentence in its reason', async () => {
    await db.updateTable('projects').set({ claude_signin: null }).execute()
    const claude = recordingClaude()
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
      title: 'Retries',
    })
    await api('POST', `/api/tasks/${created.id}/actions/rephrase-title`)
    const f = fleet({})
    await daemonOf(f, claude.bin).runTitleOnce()
    expect(claude.envs()).toEqual([])
    const [run] = await runs(created.id)
    expect(run).toMatchObject({ status: 'failed' })
    expect(run!.failure_reason).toContain(NOT_CHOSEN)
  })

  it('blocks on an account whose token cannot be read', async () => {
    const id = await useAccount('Work', WORK)
    await db
      .updateTable('claude_accounts')
      .set({ token_enc: 'not-a-ciphertext' })
      .where('id', '=', id)
      .execute()
    const claude = recordingClaude()
    const taskId = await approvedTask()
    const f = fleet(DELIVERY())
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('released')
    expect(claude.envs()).toEqual([])
    const errors = JSON.stringify((await eventsOf('error')).map((e) => e.payload))
    expect(errors).toContain('The token of the Claude account Work cannot be read (undecryptable)')
    expect((await task(taskId)).block).toMatchObject({ command: 'Claude sign-in' })
  })
})

describe('AC8, AC9: a help, an ideas run and a mockup run sign in too', () => {
  const NOT_CHOSEN = 'Claude sign-in is not chosen for PAY. Choose how Claude signs in on the'
  interface Side {
    name: string
    script: object
    start: () => Promise<unknown>
    reason: () => Promise<{ status: string; reason: string | null } | undefined>
  }
  const sides = async (): Promise<Side[]> => {
    const taskId = await backlogTask('Side task')
    return [
      {
        name: 'help',
        script: { helper: [[{ sleep: 10 }]] },
        start: () => askCheck(taskId),
        reason: async () => (await helpsOf(taskId))[0],
      },
      {
        name: 'ideas',
        script: { ideas: [[{ sleep: 10 }]] },
        start: () => api('POST', '/api/projects/PAY/ideas', {}),
        reason: async () =>
          (
            await api<{ requests: { status: string; reason: string | null }[] }>(
              'GET',
              '/api/projects/PAY/ideas',
            )
          ).requests[0],
      },
      {
        name: 'mockup',
        script: { mockup: [[{ sleep: 10 }]] },
        start: () => api('POST', '/api/projects/PAY/kit-suggestions', {}),
        reason: async () =>
          (
            await api<{ requests: { status: string; reason: string | null }[] }>(
              'GET',
              '/api/projects/PAY/mockups',
            )
          ).requests[0],
      },
    ]
  }
  const finished = async (side: Side) => {
    await until(
      async () => {
        const r = await side.reason()
        return r !== undefined && r.status !== 'queued' && r.status !== 'running'
      },
      `the ${side.name} run to end`,
      30_000,
    )
    return (await side.reason())!
  }
  const lane = async (side: Side, claudeBin: string) => {
    const f = fleet(side.script)
    const stop = new AbortController()
    const loop = daemonOf(f, claudeBin).helpLoop(stop.signal)
    const result = await finished(side)
    stop.abort()
    await loop
    return result
  }

  it.each(['help', 'ideas', 'mockup'])(
    'gives a %s on an account project the account’s token',
    async (name) => {
      await useAccount('Work', WORK)
      const claude = recordingClaude()
      const side = (await sides()).find((s) => s.name === name)!
      await side.start()
      await lane(side, claude.bin)
      const seen = claude.envs()
      expect(seen.length).toBeGreaterThan(0)
      for (const env of seen) {
        expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK)
        expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      }
    },
    60_000,
  )

  it.each(['help', 'ideas', 'mockup'])(
    'fails a %s of a project with nothing chosen with the sentence',
    async (name) => {
      await db.updateTable('projects').set({ claude_signin: null }).execute()
      const claude = recordingClaude()
      const side = (await sides()).find((s) => s.name === name)!
      await side.start()
      const result = await lane(side, claude.bin)
      expect(claude.envs()).toEqual([])
      expect(result.status).toBe('failed')
      expect(result.reason).toContain(NOT_CHOSEN)
    },
    60_000,
  )
})

describe('AC12: a token is written nowhere', () => {
  it('is in no event, block, server log, runner output or run file of a run that works', async () => {
    await useAccount('Work', WORK)
    const output: string[] = []
    for (const method of ['log', 'error', 'warn', 'info'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(' '))
      })
    const claude = recordingClaude()
    const taskId = await approvedTask()
    const f = fleet(DELIVERY())
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('review')
    const stored = await db.selectFrom('events').selectAll().execute()
    expect(JSON.stringify(stored)).not.toContain(WORK)
    expect(JSON.stringify(await task(taskId))).not.toContain(WORK)
    expect(serverLog.join('')).not.toContain(WORK)
    expect(output.join('\n')).not.toContain(WORK)
    if (process.platform !== 'win32') {
      let found = ''
      try {
        found = execFileSync('grep', ['-rlF', WORK, f.home], { encoding: 'utf8' })
      } catch {
        // grep exits 1 when it finds nothing.
      }
      expect(found).toBe('')
    }
  })
})

describe('AC12: refused token and failed sign-in call', () => {
  const everywhere = async (f: { home: string }, output: string[], taskId: string) => {
    expect(JSON.stringify(await db.selectFrom('events').selectAll().execute())).not.toContain(WORK)
    expect(JSON.stringify(await task(taskId))).not.toContain(WORK)
    expect(serverLog.join('')).not.toContain(WORK)
    expect(output.join('\n')).not.toContain(WORK)
    if (process.platform !== 'win32') {
      let found = ''
      try {
        found = execFileSync('grep', ['-rlF', WORK, f.home], { encoding: 'utf8' })
      } catch {
        // grep exits 1 when it finds nothing.
      }
      expect(found).toBe('')
    }
  }
  const capture = () => {
    const output: string[] = []
    for (const method of ['log', 'error', 'warn', 'info'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(' '))
      })
    return output
  }

  it('is in no event, block, log or file of a run a refused token ends', async () => {
    await useAccount('Work', WORK)
    const output = capture()
    const claude = recordingClaude()
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ errorResult: 'Failed to authenticate. API Error: 401 invalid token' }]],
    })
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('released')
    expect((await task(taskId)).block).toMatchObject({
      cause: 'refused',
      refusal: 'sign_in',
      account: 'Work',
    })
    await everywhere(f, output, taskId)
  })

  it('is in nothing when the sign-in call fails with the token in its body', async () => {
    await useAccount('Work', WORK)
    const output = capture()
    const claude = recordingClaude()
    const taskId = await approvedTask()
    const f = fleet(DELIVERY())
    const failing: typeof fetch = (input, init) =>
      String(input).includes('/api/runner/claude-sign-in')
        ? Promise.resolve(new Response(JSON.stringify({ token: WORK }), { status: 500 }))
        : fetch(input, init)
    const d = f.daemonWith(
      { CLAUDE_BIN: claude.bin },
      { env: isolatedEnv(), api: new BoardApi(base, RUNNER_KEY, failing) },
    )
    expect(await d.runOnce()).toBe('released')
    expect(claude.envs()).toEqual([])
    expect((await task(taskId)).block).toMatchObject({ command: 'Claude sign-in' })
    const errors = JSON.stringify((await eventsOf('error')).map((e) => e.payload))
    expect(errors).toContain('The board could not say how Claude signs in for PAY.')
    await everywhere(f, output, taskId)
  })
})

describe('AC13: a machine project records machine', () => {
  it('holds an event with claude_account machine', async () => {
    const claude = recordingClaude()
    await approvedTask()
    const f = fleet(DELIVERY())
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('review')
    const accounts = (await db.selectFrom('events').select('payload').execute())
      .map((e) => (e.payload as { claude_account?: string }).claude_account)
      .filter((a) => a !== undefined)
    expect(accounts.length).toBeGreaterThan(0)
    expect(new Set(accounts)).toEqual(new Set(['machine']))
  })
})

describe('AC13: a resume signs in as the project is then', () => {
  it('records each process’s account and uses the account chosen while the run waited', async () => {
    await useAccount('Work', WORK)
    const home = await api<{ id: string }>('POST', '/api/claude-accounts', {
      name: 'Home',
      token: HOME,
    })
    const claude = recordingClaude()
    const taskId = await approvedTask()
    const f = fleet({
      ...DELIVERY(),
      builder: [[ASK], builds('export const delays = [1, 2, 4]\n')],
    })
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('released')
    const before = claude.envs().length
    await api('PATCH', '/api/projects/PAY', {
      claude_signin: 'account',
      claude_account_id: home.id,
    })
    await answer((await task(taskId)).approval!.id, { option_id: 'b' })
    expect(await daemonOf(f, claude.bin).runOnce()).toBe('review')
    const seen = claude.envs()
    expect(seen.slice(0, before).every((env) => env.CLAUDE_CODE_OAUTH_TOKEN === WORK)).toBe(true)
    expect(seen.slice(before).every((env) => env.CLAUDE_CODE_OAUTH_TOKEN === HOME)).toBe(true)
    const accounts = (await db.selectFrom('events').select('payload').orderBy('ts').execute())
      .map((e) => (e.payload as { claude_account?: string }).claude_account)
      .filter((a): a is string => a !== undefined)
    expect(accounts).toContain('Work')
    expect(accounts.at(-1)).toBe('Home')
    expect(JSON.stringify(await db.selectFrom('events').selectAll().execute())).not.toContain(HOME)
  })
})

describe('AC20: the ignored-variable line', () => {
  const said = (lines: string[]) => lines.filter((l) => l.includes('BOARD_CLAUDE_TOKEN'))
  const capture = () => {
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    return lines
  }

  it('is written once on a local board when the variable was set, and not when blank', async () => {
    const lines = capture()
    await approvedTask('First')
    await approvedTask('Second')
    const f = fleet(DELIVERY())
    const set = daemonOf(f, FAKE_CLAUDE, 'x')
    await set.runOnce()
    await set.runOnce()
    expect(said(lines)).toEqual([IGNORED_TOKEN_LINE])
    const blank = capture()
    await approvedTask('Third')
    const other = daemonOf(f, FAKE_CLAUDE, ' ')
    await other.runOnce()
    expect(said(blank)).toEqual([])
  })
})
