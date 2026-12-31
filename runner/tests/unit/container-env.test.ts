import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { childEnv } from '../../src/child-env.js'
import { checkTestCommand, missingProgram } from '../../src/command-check.js'
import { RunContainer } from '../../src/container/run-container.js'
import { realExec, type Exec } from '../../src/exec.js'
import { linkedInContainer } from '../../src/linked.js'
import { runProcess } from '../../src/phases/process.js'
import { prepareContainerRunDir } from '../../src/phases/run-dir.js'
import type { EventSink } from '../../src/sink.js'
import { runTestCommand } from '../../src/test-command.js'
import { FakeEngine, type FakeExec } from '../fake/fake-engine.js'

/** The runner's environment of AC20. */
const RUNNER_ENV: NodeJS.ProcessEnv = {
  BOARD_CLAUDE_TOKEN: 'ignored-on-local',
  RUNNER_KEY: 'runner-key',
  HOME_ONLY: 'home-only',
  NPM_TOKEN: 'npm-token',
}

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'env-'))
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

let runs = 0
function isolated(
  onExec?: (exec: FakeExec) => { cmd: string; args: string[] },
  { env = RUNNER_ENV, names = ['NPM_TOKEN'] } = {},
) {
  const runId = `r${++runs}`
  const engine = new FakeEngine(onExec)
  const worktree = join(home, 'worktrees', runId)
  const runDir = join(home, 'runs', runId)
  const linked = join(home, 'worktrees', `${runId}-linked`, 'KIT')
  mkdirSync(worktree, { recursive: true })
  mkdirSync(runDir, { recursive: true })
  const box = new RunContainer({
    engine,
    home,
    runId,
    worktree,
    runDir,
    linked: () => [{ key: 'KIT', path: linked }],
    isolation: { run_image: null, container_env: names },
    boardUrl: 'http://127.0.0.1:4100',
    env,
    identity: () => Promise.resolve({ name: 'Owner', email: 'owner@example.com' }),
  })
  return { engine, box, runId, worktree, runDir, linked }
}

/** One build session in the run's container, signed in with an account's token. */
async function session(run: ReturnType<typeof isolated>) {
  await runProcess(
    {
      runId: run.runId,
      phaseId: 'p1',
      phase: 'build',
      attempt: 1,
      prompt: 'go',
      sessionId: 's1',
      resume: false,
      worktree: run.worktree,
      runDir: run.runDir,
      budgetUsd: null,
      baseline: {},
      token: 'run-token',
    },
    {
      sink: { send: () => Promise.resolve() } as unknown as EventSink,
      claudeBin: join(home, 'no-such-claude'),
      boardUrl: 'http://127.0.0.1:4100',
      allowUntested: false,
      runnerCode: 'code',
      pauseGraceMs: 100,
      stopGraceMs: 100,
      markerPollMs: 50,
      box: run.box,
      signIn: () => Promise.resolve({ account: 'Work', token: 'account-token' }),
    },
  )
}

describe('what an isolated run’s processes are given (AC20)', () => {
  it('runs Claude in the container with the token, the listed names and container paths', async () => {
    const run = isolated()
    await session(run)
    const [claude] = run.engine.execs
    expect(claude?.argv[0]).toBe('claude')
    expect(claude?.argv).toEqual(
      expect.arrayContaining([
        '/board/run/agents.json',
        '/board/run/settings.json',
        '/board/run/mcp.json',
      ]),
    )
    expect(claude?.env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: 'account-token',
      NPM_TOKEN: 'npm-token',
      BOARD_RUN_TOKEN: 'run-token',
      BOARD_RUN_DIR: '/board/run',
      BOARD_WORKTREE: '/board/worktree',
      BOARD_LINKED_DIR: '/board/linked',
      CLAUDE_CODE_USE_POWERSHELL_TOOL: '0',
      CHARTER_SKIP_PLUGINS: '1',
    })
    expect(claude?.env).not.toHaveProperty('RUNNER_KEY')
    expect(claude?.env).not.toHaveProperty('HOME_ONLY')
    expect(claude?.env).not.toHaveProperty('BOARD_CLAUDE_TOKEN')
    expect(JSON.stringify(claude?.env)).not.toContain('ignored-on-local')
  })

  it.each([
    {
      name: 'a setup command',
      env: undefined,
      given: { NPM_TOKEN: 'npm-token', CHARTER_SKIP_PLUGINS: '1' },
    },
    {
      name: 'a test command',
      env: { BOARD_TESTS_PASSED_AT: 'abc' },
      given: { NPM_TOKEN: 'npm-token', BOARD_TESTS_PASSED_AT: 'abc', CHARTER_SKIP_PLUGINS: '1' },
    },
  ])('gives $name the listed names and never the token', async ({ env, given }) => {
    const run = isolated(() => ({ cmd: process.execPath, args: ['-e', 'console.log("ran")'] }))
    const result = await runTestCommand('npm test', run.worktree, {
      timeoutMs: 30_000,
      box: run.box,
      ...(env === undefined ? {} : { env }),
    })
    expect(result).toMatchObject({ exitCode: 0, output: 'ran\n' })
    expect(run.engine.execs[0]?.argv).toEqual(['sh', '-c', 'npm test'])
    expect(run.engine.execs[0]?.env).toEqual(given)
  })

  it('AC2, AC4: CHARTER_SKIP_PLUGINS=1 replaces a listed name’s inherited value', async () => {
    const listed = {
      env: { ...RUNNER_ENV, CHARTER_SKIP_PLUGINS: '0' },
      names: ['NPM_TOKEN', 'CHARTER_SKIP_PLUGINS'],
    }
    const ran = () => ({ cmd: process.execPath, args: ['-e', 'console.log("ran")'] })
    const commands = isolated(ran, listed)
    for (const env of [undefined, { BOARD_TESTS_PASSED_AT: 'abc' }])
      await runTestCommand('npm test', commands.worktree, {
        timeoutMs: 30_000,
        box: commands.box,
        ...(env === undefined ? {} : { env }),
      })
    const claude = isolated(undefined, listed)
    await session(claude)
    const given = [...commands.engine.execs, claude.engine.execs[0]]
    expect(given.map((exec) => exec?.env.CHARTER_SKIP_PLUGINS)).toEqual(['1', '1', '1'])
  })

  it('gives a host process neither the board’s keys nor its Claude token', () => {
    const host = childEnv(RUNNER_ENV, { platform: 'linux' })
    expect(host).toEqual({ HOME_ONLY: 'home-only', NPM_TOKEN: 'npm-token' })
  })

  it('stops the container when a command outlives its timeout (R23)', async () => {
    const run = isolated(() => ({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 3000)'],
    }))
    const result = await runTestCommand('npm test', run.worktree, {
      timeoutMs: 200,
      box: run.box,
    })
    expect(result.timedOut).toBe(true)
    expect(run.engine.containers.get(`board-run-${run.runId}`)?.running).toBe(false)
  }, 20_000)

  it('AC18: counts no time the container took to be made ready as slept', async () => {
    const run = isolated()
    let moved = 0
    const ensure = run.box.ensure.bind(run.box)
    run.box.ensure = () => {
      moved += 3_600_000
      return ensure()
    }
    const result = await runTestCommand('npm test', run.worktree, {
      timeoutMs: 10_000,
      box: run.box,
      clock: () => Date.now() + moved,
    })
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, sleptMs: 0 })
    expect(result.durationMs).toBeGreaterThanOrEqual(3_600_000)
  }, 20_000)

  it.each([
    { name: 'its timeout', timeoutMs: 500, stopAfterMs: null },
    { name: 'the daemon’s stop', timeoutMs: 600_000, stopAfterMs: 300 },
  ])(
    'AC19: goes on reading the clock while $name ends a command',
    async ({ timeoutMs, stopAfterMs }) => {
      const stop = new AbortController()
      const run = isolated(() => {
        if (stopAfterMs !== null) setTimeout(() => stop.abort(), stopAfterMs)
        return { cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 4000)'] }
      })
      const from = Date.now()
      const result = await runTestCommand('npm test', run.worktree, {
        timeoutMs,
        box: run.box,
        signal: stop.signal,
        clock: () => from + (Date.now() - from) * 4,
      })
      expect(result).toMatchObject({ timedOut: stopAfterMs === null, sleptMs: 0 })
    },
    20_000,
  )
})

describe('the context ceiling’s read of an isolated run’s clone (R14)', () => {
  /** One message past the ceiling, then the turn's end once the runner has read git. */
  const CROSSES = `
    const fs = require('node:fs')
    const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n')
    const stream = (event) => say({ type: 'stream_event', parent_tool_use_id: null, event })
    stream({ type: 'message_start', message: { model: 'm', usage: {} } })
    stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 170000 } })
    const wait = setInterval(() => {
      if (!fs.existsSync(process.argv[1])) return
      clearInterval(wait)
      say({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, modelUsage: {} })
      process.exit(0)
    }, 10)
  `

  it('runs no program the clone’s configuration names', async () => {
    const read = join(home, 'ceiling-read')
    const ran = join(home, 'fsmonitor-ran')
    const run = isolated(() => ({ cmd: process.execPath, args: ['-e', CROSSES, read] }))
    const git = (...args: string[]) => execFileSync('git', ['-C', run.worktree, ...args])
    git('init', '-q')
    git('-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '--allow-empty', '-m', 'one')
    git('config', 'core.fsmonitor', `echo ran > "${ran.replaceAll('\\', '/')}" #`)
    const ceilingExec: Exec = async (cmd, args, options) => {
      const out = await realExec(cmd, args, options)
      if (args.includes('status')) writeFileSync(read, '')
      return out
    }
    await runProcess(
      {
        runId: run.runId,
        phaseId: 'p1',
        phase: 'build',
        attempt: 1,
        prompt: 'go',
        sessionId: 's1',
        resume: false,
        worktree: run.worktree,
        runDir: run.runDir,
        budgetUsd: null,
        baseline: {},
        token: 'run-token',
      },
      {
        sink: { send: () => Promise.resolve() } as unknown as EventSink,
        claudeBin: join(home, 'no-such-claude'),
        boardUrl: 'http://127.0.0.1:4100',
        allowUntested: false,
        runnerCode: 'code',
        pauseGraceMs: 100,
        stopGraceMs: 100,
        markerPollMs: 50,
        contextCeiling: 150_000,
        ceilingExec,
        box: run.box,
      },
    )
    expect(existsSync(read)).toBe(true)
    expect(existsSync(ran)).toBe(false)
  }, 30_000)
})

describe('the command checks of an isolated run', () => {
  it.each([
    { name: 'the test command', check: 'test' as const, code: 0, found: true },
    { name: 'a test command it lacks', check: 'test' as const, code: 1, found: false },
    { name: 'a Start task’s program', check: 'program' as const, code: 0, found: true },
    { name: 'a program it lacks', check: 'program' as const, code: 1, found: false },
  ])('looks for $name in the container', async ({ check, code, found }) => {
    const run = isolated(() => ({ cmd: process.execPath, args: ['-e', `process.exit(${code})`] }))
    const result =
      check === 'test'
        ? await checkTestCommand('only-there', run.worktree, {}, 'no-such-shell', run.box)
        : await missingProgram('only-there', run.worktree, {}, 'no-such-shell', run.box)
    expect(result === null).toBe(found)
    expect(run.engine.execs[0]?.argv).toEqual([
      'sh',
      '-c',
      'command -v -- "$1"',
      'sh',
      'only-there',
    ])
  })
})

describe('the run directory of an isolated run', () => {
  it('runs the hooks from the mounted code and reads saved results there', () => {
    const dir = join(home, 'settings')
    prepareContainerRunDir(dir)
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
      permissions: { allow: string[] }
      hooks: { PreToolUse: { hooks: { command: string; args: string[] }[] }[] }
    }
    expect(settings.hooks.PreToolUse[0]?.hooks[0]).toMatchObject({
      command: 'node',
      args: ['/board/runner/bin/board-cli.mjs', 'guard'],
    })
    expect(settings.permissions.allow[0]).toBe('Read(//board/claude/projects/**/tool-results/**)')
  })

  it('reads the linked checkouts at the container’s paths, leaving the file as it is', () => {
    const file = join(home, 'linked.json')
    const listed = [{ key: 'KIT', path: 'C:\\w\\KIT', repo_path: 'C:\\repos\\kit' }]
    writeFileSync(file, JSON.stringify(listed))
    expect(linkedInContainer(listed, '/board/linked')).toEqual([
      { key: 'KIT', path: '/board/linked/KIT', repo_path: 'C:\\repos\\kit' },
    ])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(listed)
  })
})
