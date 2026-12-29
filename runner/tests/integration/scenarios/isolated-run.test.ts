import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectShell } from '@board/platform'
import {
  setBoardProject,
  useAccount,
  useScenarioBoard,
  ASK,
  PLAN,
  SAVE,
  answer,
  api,
  approvedTask,
  builds,
  db,
  draftingTask,
  eventsOf,
  fleet,
  isolatedEnv,
  report,
  setSetup,
  target,
  task,
} from './harness.js'
import { FakeEngine, type FakeExec } from '../../fake/fake-engine.js'
import type { EngineResult } from '../../../src/container/engine.js'
import { BOARD_CHECKOUT } from '../../../src/child-env.js'
import { scriptProgram } from '../../fake/programs.js'

useScenarioBoard(import.meta.filename)

// A run of a project with a limit above 1: a clone and a container, here a fake engine's, whose
// processes a stand-in runs on this machine with the container's paths mapped back.

const FAKE_CLAUDE_TS = join(import.meta.dirname, '../../fake/fake-claude.ts')
let origins: string
let savedBase: string | undefined

beforeEach(async () => {
  await setBoardProject('PAY')
  origins = mkdtempSync(join(tmpdir(), 'isolated-origins-'))
  execFileSync('git', ['clone', '--bare', target.remote, join(origins, 'owner', 'pay.git')], {
    stdio: 'ignore',
  })
  savedBase = process.env.GIT_CLONE_BASE
  process.env.GIT_CLONE_BASE = origins
  await db.updateTable('projects').set({ run_limit: 2 }).execute()
  // An isolated run on a local board signs in with an account, never the runner's own token.
  await useAccount()
})
afterEach(() => {
  if (savedBase === undefined) delete process.env.GIT_CLONE_BASE
  else process.env.GIT_CLONE_BASE = savedBase
})

/** What a container's mounts put where: each in-container path and the path it stands for. */
function mountsOf(engine: FakeEngine, name: string): [string, string][] {
  const args = engine.containers.get(name)?.args ?? []
  return args
    .flatMap((arg, i) => (arg === '--mount' ? [args[i + 1] ?? ''] : []))
    .flatMap((mount): [string, string][] => {
      const source = /src=([^,]+)/.exec(mount)?.[1] ?? ''
      const destination = /dst=([^,]+)/.exec(mount)?.[1] ?? ''
      return mount.startsWith('type=bind') ? [[destination, source]] : []
    })
    .concat([
      ['/board/runner', join(BOARD_CHECKOUT, 'runner')],
      ['/board/platform', join(BOARD_CHECKOUT, 'platform')],
    ])
    .sort((a, b) => b[0].length - a[0].length)
}

/** The host process that stands in for one started in a fake container. */
function standIn(engine: FakeEngine, exec: FakeExec) {
  const mounts = mountsOf(engine, exec.container)
  const host = (text: string) =>
    mounts.reduce(
      (result, [inside, outside]) => result.replaceAll(inside, outside.replaceAll('\\', '/')),
      text,
    )
  const env = {
    ...process.env,
    ...Object.fromEntries(Object.entries(exec.env).map(([key, value]) => [key, host(value)])),
  }
  const cwd = host(exec.cwd)
  const [program, ...args] = exec.argv
  if (program !== 'claude') {
    const shell = projectShell({ platform: process.platform, env: process.env })
    return { cmd: program === 'sh' ? shell : (program ?? ''), args, cwd, env }
  }
  // Claude Code reads these files in the container; the stand-in reads copies with host paths.
  const copies = mkdtempSync(join(tmpdir(), 'isolated-run-dir-'))
  const translated = args.map((arg, i) => {
    if (!['--settings', '--agents', '--mcp-config'].includes(args[i - 1] ?? '')) return host(arg)
    const copy = join(copies, arg.split('/').at(-1) ?? 'file')
    writeFileSync(copy, host(readFileSync(host(arg), 'utf8')))
    return copy
  })
  return {
    cmd: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), FAKE_CLAUDE_TS, ...translated],
    cwd,
    env,
  }
}

/** A fake engine whose containers' processes are the stand-ins above. */
class StandInEngine extends FakeEngine {
  /** The task's runs' states at each removal of a container. */
  readonly statesAtRemoval: string[][] = []

  constructor() {
    super((exec) => standIn(this, exec))
  }

  override async run(args: string[]): Promise<EngineResult> {
    if (args[0] === 'rm') {
      const rows = await db.selectFrom('runs').select('status').execute()
      this.statesAtRemoval.push(rows.map((row) => row.status))
    }
    return super.run(args)
  }

  commands(word: string): string[][] {
    return this.calls.filter((args) => args[0] === word)
  }

  claudes(): FakeExec[] {
    return this.execs.filter((exec) => exec.argv[0] === 'claude')
  }

  shells(command: string): FakeExec[] {
    return this.execs.filter((exec) => exec.argv[0] === 'sh' && exec.argv[2] === command)
  }
}

const DELIVERY = () => ({
  planner: [[{ tool: 'save_plan', args: PLAN }]],
  builder: [builds('export const delays = [1, 2, 4]\n')],
  verifier: [[report('pass')]],
})

const WITH_HALF = { ...PLAN, steps: [{ ...PLAN.steps[0], files: ['src/retry.ts', 'half.txt'] }] }

const PAUSING = () => ({
  ...DELIVERY(),
  builder: [[ASK], builds('export const delays = [1, 2, 4]\n')],
})

/** A fleet whose daemons drive `engine`, with a host Claude Code that cannot be started. */
function isolated(script: object, engine: FakeEngine, env: NodeJS.ProcessEnv = {}) {
  const f = fleet(script)
  return {
    ...f,
    daemon: () =>
      f.daemonWith(
        { CLAUDE_BIN: join(tmpdir(), 'no-such-claude') },
        { engine, env: { ...isolatedEnv(), ...env } },
      ),
  }
}

const containers = (engine: FakeEngine) => [...engine.containers.values()]
const resume = (taskId: string) => api('POST', `/api/tasks/${taskId}/actions/resume`)
const resumedSession = (exec: FakeExec) => exec.argv[exec.argv.indexOf('--resume') + 1]
const firstSession = (exec: FakeExec) => exec.argv[exec.argv.indexOf('--session-id') + 1]

const SETUP = 'touch setup.marker'
const TEST = 'test -f src/retry.ts'

describe('AC19: where each kind of run is carried out', () => {
  it('runs an isolated delivery run’s processes and commands in its container', async () => {
    const engine = new StandInEngine()
    await setSetup(SETUP)
    await approvedTask()
    expect(await isolated(DELIVERY(), engine).daemon().runOnce()).toBe('review')
    expect(engine.claudes().map((e) => e.argv[e.argv.indexOf('--agent') + 1])).toEqual([
      'planner',
      'builder',
      'verifier',
    ])
    expect(engine.shells(SETUP).length).toBeGreaterThan(0)
    expect(engine.shells(TEST)).toHaveLength(1)
    // The command check before Plan.
    expect(engine.execs.some((e) => e.argv[2]?.startsWith('command -v'))).toBe(true)
    // Every git step of the runner's is this machine's: none went to the container.
    expect(engine.calls.filter((args) => args.includes('git'))).toEqual([])
  })

  it('runs an isolated spec run’s setup and spec-writer in its container', async () => {
    const engine = new StandInEngine()
    await setSetup(SETUP)
    await draftingTask()
    expect(
      await isolated({ 'spec-writer': [[SAVE]] }, engine)
        .daemon()
        .runOnce(),
    ).toBe('drafted')
    expect(engine.shells(SETUP)).toHaveLength(1)
    expect(engine.claudes()).toHaveLength(1)
    expect(engine.calls.filter((args) => args.includes('git'))).toEqual([])
    expect(containers(engine)).toEqual([])
  })

  it.each([
    { kind: 'delivery', ready: approvedTask, script: DELIVERY, outcome: 'review' },
    {
      kind: 'spec',
      ready: draftingTask,
      script: () => ({ 'spec-writer': [[SAVE]] }),
      outcome: 'drafted',
    },
  ])('sends nothing to the engine for a $kind run at a limit of 1', async (row) => {
    const engine = new StandInEngine()
    await db.updateTable('projects').set({ run_limit: 1 }).execute()
    await row.ready()
    const f = fleet(row.script())
    expect(await f.daemonWith({}, { engine }).runOnce()).toBe(row.outcome)
    expect(engine.calls).toEqual([])
  })
})

describe('AC20: the runner’s Claude token at its start', () => {
  it('is not given to the version check the daemon starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'version-check-'))
    const seen = join(dir, 'seen')
    const claude = scriptProgram(
      dir,
      'claude',
      `import { writeFileSync } from 'node:fs'
if (process.argv.includes('--version')) {
  writeFileSync(${JSON.stringify(seen)}, process.env.BOARD_CLAUDE_TOKEN ?? 'no token')
  console.log('2.1.332 (Claude Code)')
}
`,
    )
    const f = fleet({}, { CLAUDE_BIN: claude, BOARD_CLAUDE_TOKEN: 'secret-token' })
    // Where the stop request goes on Windows, which the daemon may not have made yet.
    mkdirSync(f.home, { recursive: true })
    const runner = f.child()
    try {
      await vi.waitFor(() => expect(readFileSync(seen, 'utf8')).not.toBe(''), { timeout: 30_000 })
    } finally {
      runner.stop()
      await runner.exited()
    }
    expect(readFileSync(seen, 'utf8')).toBe('no token')
  }, 60_000)
})

describe('AC26: an isolated run’s container through its life', () => {
  it('stops and keeps it at a pause, resumes the session in it, removes it at the end', async () => {
    const engine = new StandInEngine()
    await setSetup(SETUP)
    const taskId = await approvedTask()
    const f = isolated(PAUSING(), engine)
    expect(await f.daemon().runOnce()).toBe('released')
    expect(containers(engine)).toEqual([expect.objectContaining({ running: false })])
    const [name = ''] = engine.containers.keys()
    const worktree = join(f.home, 'worktrees', name.replace('board-run-', ''))
    expect(existsSync(join(worktree, '.git'))).toBe(true)
    const paused = engine.claudes().at(-1)!
    const setups = engine.shells(SETUP).length

    await answer((await task(taskId)).approval!.id, { option_id: 'a' })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(resumedSession(engine.claudes()[2]!)).toBe(firstSession(paused))
    expect(engine.commands('create')).toHaveLength(1)
    // The kept container holds what setup installed; only the tests stage may run it again.
    expect(engine.shells(SETUP).length).toBe(setups)
    expect(containers(engine)).toEqual([])
    expect([...engine.volumes]).toEqual([])
    expect(existsSync(worktree)).toBe(false)
    // Removed only once the board had accepted the end.
    expect(engine.statesAtRemoval).toEqual([['succeeded']])
    // The board holds the path on this machine, never the container's (AC24).
    const recorded = await db.selectFrom('runs').select('worktree_path').execute()
    expect(recorded).toEqual([{ worktree_path: worktree }])
  })

  it('makes a container that is gone again, with setup, and resumes the same session', async () => {
    const engine = new StandInEngine()
    await setSetup(SETUP)
    const taskId = await approvedTask()
    const f = isolated(PAUSING(), engine)
    expect(await f.daemon().runOnce()).toBe('released')
    const paused = engine.claudes().at(-1)!
    const setups = engine.shells(SETUP).length
    engine.containers.clear()

    await answer((await task(taskId)).approval!.id, { option_id: 'a' })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(engine.commands('create')).toHaveLength(2)
    expect(engine.shells(SETUP).length).toBe(setups + 1)
    expect(resumedSession(engine.claudes()[2]!)).toBe(firstSession(paused))
  })

  it.each([
    { setup: 'passes', fails: false },
    { setup: 'fails', fails: true },
  ])(
    'keeps the builder’s unfinished files its own when setup $setup in a new container',
    async ({ fails }) => {
      const engine = new StandInEngine()
      const flag = join(origins, 'setup-fails').replaceAll('\\', '/')
      await setSetup(`touch made-by-setup && test ! -f '${flag}'`)
      const taskId = await approvedTask()
      const f = isolated(
        {
          ...DELIVERY(),
          // The leftover is a planned file, so only the tests stage's undo concerns it.
          planner: [[{ tool: 'save_plan', args: WITH_HALF }]],
          builder: [
            [{ bash: 'echo half > half.txt' }, ASK],
            [
              { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
              { bash: "git commit -qam 'back off'" },
            ],
          ],
        },
        engine,
      )
      expect(await f.daemon().runOnce()).toBe('released')
      const [name = ''] = engine.containers.keys()
      const runDir = join(f.home, 'runs', name.replace('board-run-', ''))
      engine.containers.clear()

      await answer((await task(taskId)).approval!.id, { option_id: 'a' })
      if (fails) {
        writeFileSync(flag, '')
        expect(await f.daemon().runOnce()).toBe('released')
        expect(JSON.parse(readFileSync(join(runDir, 'excluded-paths.json'), 'utf8'))).toEqual([
          'made-by-setup',
        ])
        rmSync(flag)
        await resume(taskId)
      }
      expect(await f.daemon().runOnce()).toBe('review')
      const undone = (await eventsOf('tool_call')).filter((e) => e.tool === 'undo_uncommitted')
      expect(undone.map((e) => e.payload)).toEqual([{ paths: ['half.txt'] }])
    },
  )

  it('blocks a Start run whose program its image lacks, saying to change the image', async () => {
    const engine = new StandInEngine()
    await setSetup('no-such-program-aidp install')
    const taskId = await approvedTask()
    await db.updateTable('tasks').set({ start: true }).where('id', '=', taskId).execute()

    expect(await isolated(DELIVERY(), engine).daemon().runOnce()).toBe('released')

    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output:
        'The run’s container has no command `no-such-program-aidp`: its image lacks it. Set the project’s image, in its settings, to one built FROM aidp-run-default that has it, then Resume.',
    })
  })

  it('removes it for a run cancelled while paused', async () => {
    const engine = new StandInEngine()
    const taskId = await approvedTask()
    const f = isolated(PAUSING(), engine)
    expect(await f.daemon().runOnce()).toBe('released')
    const [name = ''] = engine.containers.keys()
    const worktree = join(f.home, 'worktrees', name.replace('board-run-', ''))

    await api('POST', `/api/tasks/${taskId}/actions/cancel`)
    expect(await f.daemon().runOnce()).toBe('cleaned')
    expect(containers(engine)).toEqual([])
    expect([...engine.volumes]).toEqual([])
    expect(existsSync(worktree)).toBe(false)
  })

  it('only logs a removal that fails, and leaves the outcome as it was', async () => {
    const engine = new StandInEngine()
    engine.failing.add('rm')
    await approvedTask()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(await isolated(DELIVERY(), engine).daemon().runOnce()).toBe('review')
      expect(logged.mock.calls.flat().join('\n')).toContain('was not removed')
    } finally {
      logged.mockRestore()
    }
  })

  it('leaves none running when the daemon stops, and stops one a dead daemon left', async () => {
    const engine = new StandInEngine()
    await approvedTask()
    const f = isolated(
      { ...DELIVERY(), planner: [[{ sleep: 60_000 }, { tool: 'save_plan', args: PLAN }]] },
      engine,
    )
    const stop = new AbortController()
    const looping = f.daemon().loop(stop.signal)
    await vi.waitFor(() => expect(engine.claudes()).toHaveLength(1), { timeout: 30_000 })
    stop.abort()
    await looping
    expect(containers(engine)).toEqual([expect.objectContaining({ running: false })])

    // As a daemon that was killed leaves it.
    for (const container of containers(engine)) container.running = true
    const later = new AbortController()
    const again = f.daemon().loop(later.signal)
    await vi.waitFor(() => expect(containers(engine)[0]?.running).toBe(false))
    later.abort()
    await again
  })
})

interface Cause {
  name: string
  /** Puts the cause in place; returns what removes it. */
  arrange: (engine: StandInEngine, env: NodeJS.ProcessEnv) => Promise<() => Promise<unknown>>
  said: string
}

const CAUSES: Cause[] = [
  {
    name: 'no Linux container engine',
    arrange: async (engine) => {
      engine.os = 'windows'
      return async () => (engine.os = 'linux')
    },
    said: 'Linux containers',
  },
  {
    name: 'no Claude account chosen',
    arrange: async () => {
      await db
        .updateTable('projects')
        .set({ claude_signin: 'machine', claude_account_id: null })
        .execute()
      return async () => {
        const [account] = await api<{ id: string }[]>('GET', '/api/claude-accounts')
        await api('PATCH', '/api/projects/PAY', {
          claude_signin: 'account',
          claude_account_id: account!.id,
        })
      }
    },
    said: 'An isolated run needs a Claude account',
  },
  {
    name: 'a default image that does not build',
    arrange: async (engine) => {
      engine.failing.add('build')
      return async () => engine.failing.delete('build')
    },
    said: 'default image could not be built',
  },
  {
    name: 'a project image that cannot be pulled',
    arrange: async () => {
      await db.updateTable('projects').set({ run_image: 'acme/none' }).execute()
      return () => db.updateTable('projects').set({ run_image: null }).execute()
    },
    said: 'acme/none could not be pulled',
  },
  {
    name: 'a project image not built on the default',
    arrange: async (engine) => {
      engine.registry.set('acme/own', { id: 'sha256:own', hash: 'other' })
      await db.updateTable('projects').set({ run_image: 'acme/own' }).execute()
      return () => db.updateTable('projects').set({ run_image: null }).execute()
    },
    said: 'acme/own is not built on',
  },
  {
    name: 'a listed name with no value',
    arrange: async (_, env) => {
      await db
        .updateTable('projects')
        .set({ container_env: ['NPM_TOKEN'] })
        .execute()
      return async () => (env.NPM_TOKEN = 'npm')
    },
    said: 'NPM_TOKEN',
  },
  {
    name: 'a mirror that cannot be made',
    arrange: async () => {
      const good = process.env.GIT_CLONE_BASE!
      process.env.GIT_CLONE_BASE = join(origins, 'nowhere')
      return async () => (process.env.GIT_CLONE_BASE = good)
    },
    said: 'owner/pay.git',
  },
]

describe('AC28: an isolated run that cannot be isolated', () => {
  it.each(CAUSES)('blocks on $name, and goes on at Resume', async ({ arrange, said }) => {
    const engine = new StandInEngine()
    const env: NodeJS.ProcessEnv = isolatedEnv()
    const mend = await arrange(engine, env)
    const taskId = await approvedTask()
    const f = fleet(DELIVERY())
    const daemon = () =>
      f.daemonWith({ CLAUDE_BIN: join(tmpdir(), 'no-such-claude') }, { engine, env })
    expect(await daemon().runOnce()).toBe('released')
    expect((await task(taskId)).block).toMatchObject({ cause: 'step_failed' })
    const errors = await eventsOf('error')
    expect(JSON.stringify(errors.map((e) => e.payload))).toContain(said)
    expect(engine.claudes()).toEqual([])
    expect(f.calls()).toEqual([])

    await mend()
    await resume(taskId)
    expect(await daemon().runOnce()).toBe('review')
  })
})
