import { execFileSync, type ChildProcess, type spawn as spawnType } from 'node:child_process'
import { EventEmitter, getEventListeners } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BoardApi } from '../../src/api.js'
import { PHASES } from '../../src/phases/agents.js'
import {
  runProcess,
  StartFailure,
  VERSION_CHECK_COMMAND,
  type ProcessInput,
} from '../../src/phases/process.js'
import { CODE_MOVED_MARKER, prepareRunDir, writeExcluded } from '../../src/phases/run-dir.js'
import { realExec, type Exec } from '../../src/exec.js'
import { targetRepository, useTestGitIdentity } from './target-repo.js'
import { EventSink } from '../../src/sink.js'
import { fakeProgram, scriptProgram } from '../fake/programs.js'

// A pass-through: the real spawn, unless a test sets an override (reset after each test).
const mocked = vi.hoisted(() => ({ override: null as null | ((...args: unknown[]) => unknown) }))
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    spawn: (...args: unknown[]) =>
      mocked.override === null
        ? (actual.spawn as (...a: unknown[]) => unknown)(...args)
        : mocked.override(...args),
  }
})
const { spawn } = await vi.importActual<{ spawn: typeof spawnType }>('node:child_process')
afterEach(() => {
  mocked.override = null
})

const WINDOWS = process.platform === 'win32'

/** A node program standing in for `claude`: `source` is its ES module, run with the args given. */
const nodeStandIn = (source: string): string =>
  scriptProgram(mkdtempSync(join(tmpdir(), 'claude-')), 'claude', source)

/** A stand-in whose `body` runs with `dir`, the run directory, and `writeFileSync` in scope. */
const standIn = (body: string): string =>
  nodeStandIn(
    `import { writeFileSync } from 'node:fs'\nconst dir = process.env.BOARD_RUN_DIR\n${body}\n`,
  )

/** What the stand-ins do. An empty body exits 0 at once without reading stdin. */
const EXITS = ''
const SLEEPS_30S = 'setTimeout(() => {}, 30_000)'
const PAUSES = "writeFileSync(dir + '/paused', '')"

const TIMING = { pauseGraceMs: 200, stopGraceMs: 300, markerPollMs: 20 }

function setUp(body: string) {
  const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
  prepareRunDir(runDir)
  const api = { sendEvents: async () => 0 } as unknown as BoardApi
  const input: ProcessInput = {
    runId: '00000000-0000-4000-8000-000000000001',
    phaseId: '00000000-0000-4000-8000-000000000002',
    phase: 'build',
    attempt: 1,
    prompt: '<task/>',
    sessionId: '00000000-0000-4000-8000-000000000003',
    resume: false,
    worktree: tmpdir(),
    runDir,
    budgetUsd: null,
    baseline: {},
    token: 't',
  }
  const deps = {
    sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 't'),
    claudeBin: standIn(body),
    boardUrl: 'http://127.0.0.1:1',
    runnerCode: 'start-code',
    allowUntested: false,
    ...TIMING,
  }
  return { runDir, input, deps, pidFile: join(runDir, 'build-1.pid') }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('runProcess', () => {
  it('AC1: puts the worktree in the env as BOARD_WORKTREE', async () => {
    const { runDir, input, deps } = setUp(
      "writeFileSync(dir + '/worktree.txt', process.env.BOARD_WORKTREE ?? '')",
    )
    await runProcess(input, deps)
    expect(readFileSync(join(runDir, 'worktree.txt'), 'utf8')).toBe(input.worktree)
  })

  it('passes the run variables and none of the runner’s own', async () => {
    const saved = { ...process.env }
    Object.assign(process.env, {
      RUNNER_KEY: 'k',
      DATABASE_URL: 'd',
      PORT: '1',
      BOARD_HOME: '/the/real/home',
    })
    try {
      const { runDir, input, deps } = setUp(
        "writeFileSync(dir + '/env.txt', Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n'))",
      )
      await runProcess(input, deps)
      const lines = readFileSync(join(runDir, 'env.txt'), 'utf8').split('\n')
      for (const name of ['RUNNER_KEY=', 'DATABASE_URL=', 'PORT=', 'BOARD_HOME=']) {
        expect(lines.some((line) => line.startsWith(name))).toBe(false)
      }
      const expected = {
        BOARD_URL: deps.boardUrl,
        BOARD_RUN_TOKEN: input.token,
        BOARD_RUN_ID: input.runId,
        BOARD_PHASE_ID: input.phaseId,
        BOARD_PHASE: input.phase,
        BOARD_AGENT: PHASES[input.phase].agent,
        BOARD_RUN_DIR: runDir,
        BOARD_WORKTREE: input.worktree,
        BOARD_RUNNER_CODE: 'start-code',
        // AC14: the PowerShell tool is off for every process.
        CLAUDE_CODE_USE_POWERSHELL_TOOL: '0',
      }
      for (const [key, value] of Object.entries(expected)) {
        expect(lines).toContain(`${key}=${value}`)
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    }
  })

  // Every phase there is, so that one added later is covered too.
  it.each(Object.keys(PHASES) as ProcessInput['phase'][])(
    'AC3: gives a %s session CHARTER_SKIP_PLUGINS=1 over an inherited value',
    async (phase) => {
      const saved = process.env.CHARTER_SKIP_PLUGINS
      process.env.CHARTER_SKIP_PLUGINS = '0'
      try {
        const { runDir, input, deps } = setUp(
          "writeFileSync(dir + '/plugins.txt', String(process.env.CHARTER_SKIP_PLUGINS))",
        )
        await runProcess({ ...input, phase }, deps)
        expect(readFileSync(join(runDir, 'plugins.txt'), 'utf8')).toBe('1')
      } finally {
        if (saved === undefined) delete process.env.CHARTER_SKIP_PLUGINS
        else process.env.CHARTER_SKIP_PLUGINS = saved
      }
    },
  )

  // R1, R2: Verify and help sessions write their cache at the five-minute rate.
  describe('FORCE_PROMPT_CACHING_5M', () => {
    const rows: { phase: ProcessInput['phase']; resume: boolean; set: boolean }[] = [
      ...(['verify', 'help'] as const).flatMap((phase) =>
        [false, true].map((resume) => ({ phase, resume, set: true })),
      ),
      ...(['spec', 'plan', 'build', 'title', 'rephrase', 'ideas'] as const).map((phase) => ({
        phase,
        resume: false,
        set: false,
      })),
    ]
    it.each(rows)('$phase (resume $resume): set is $set', async ({ phase, resume, set }) => {
      const saved = process.env.FORCE_PROMPT_CACHING_5M
      delete process.env.FORCE_PROMPT_CACHING_5M
      try {
        const { runDir, input, deps } = setUp(
          "writeFileSync(dir + '/cache.txt', String(process.env.FORCE_PROMPT_CACHING_5M))",
        )
        await runProcess({ ...input, phase, resume }, deps)
        expect(readFileSync(join(runDir, 'cache.txt'), 'utf8')).toBe(set ? '1' : 'undefined')
      } finally {
        if (saved !== undefined) process.env.FORCE_PROMPT_CACHING_5M = saved
      }
    })
  })

  // R10: what the session is told on a resume after the runner restarted on its new code.
  describe('the code-moved marker', () => {
    const LINE = 'The runner restarted on its new code since your last turn; tool calls work again.'
    const rows: {
      name: string
      resume: boolean
      marker: boolean
      prompt: string
      expected: string
    }[] = [
      {
        name: 'a resume with the marker',
        resume: true,
        marker: true,
        prompt: 'INTERRUPTED',
        expected: `${LINE}\n\nINTERRUPTED`,
      },
      {
        name: 'a resume with the marker and a note',
        resume: true,
        marker: true,
        prompt: 'NOTE\n\nINTERRUPTED',
        expected: `${LINE}\n\nNOTE\n\nINTERRUPTED`,
      },
      {
        name: 'a resume without the marker',
        resume: true,
        marker: false,
        prompt: 'INTERRUPTED',
        expected: 'INTERRUPTED',
      },
      {
        name: 'a new session with the marker',
        resume: false,
        marker: true,
        prompt: '<task/>',
        expected: '<task/>',
      },
    ]
    it.each(rows)('$name', async ({ resume, marker, prompt, expected }) => {
      const { runDir, input, deps } = setUp(
        "import { createInterface } from 'node:readline'\n" +
          "createInterface({ input: process.stdin }).once('line', (line) => {\n" +
          "  writeFileSync(dir + '/prompt.txt', line)\n" +
          '  process.exit(0)\n' +
          '})',
      )
      if (marker) writeFileSync(join(runDir, CODE_MOVED_MARKER), '')
      await runProcess({ ...input, resume, prompt }, deps)
      const line = JSON.parse(readFileSync(join(runDir, 'prompt.txt'), 'utf8')) as {
        message: { content: string }
      }
      expect(line.message.content).toBe(expected)
      expect(existsSync(join(runDir, CODE_MOVED_MARKER))).toBe(false)
    })
  })

  it('keeps a pid file while the process runs, and removes it after', async () => {
    const { input, deps, pidFile } = setUp('setTimeout(() => {}, 400)')
    const running = runProcess(input, deps)
    await new Promise((done) => setTimeout(done, 150))
    expect(existsSync(pidFile)).toBe(true)
    const result = await running
    expect(result).toMatchObject({ exitCode: 0, stopped: 'no', interrupted: false })
    expect(existsSync(pidFile)).toBe(false)
  })

  it('ends a process that keeps going after the pause, once its grace is over', async () => {
    const { input, deps } = setUp(`${PAUSES}\n${SLEEPS_30S}`)
    const started = Date.now()
    const result = await runProcess(input, deps)
    expect(result).toMatchObject({ stopped: 'paused', interrupted: true })
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMING.pauseGraceMs)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('lets a process that pauses and ends its turn end by itself', async () => {
    const { input, deps } = setUp(PAUSES)
    expect(await runProcess(input, deps)).toMatchObject({ stopped: 'paused', interrupted: false })
  })

  it('pauses on the heartbeat’s word when no marker comes', async () => {
    const { input, deps } = setUp(SLEEPS_30S)
    let asked = false
    setTimeout(() => (asked = true), 100)
    const result = await runProcess(input, { ...deps, pauseRequested: () => asked })
    expect(result).toMatchObject({ stopped: 'paused', interrupted: true })
  })

  it.each([
    { name: 'a pause', stopped: 'paused', how: 'marker' },
    { name: 'a cancel', stopped: 'cancelled', how: 'signal' },
    { name: 'the daemon stopping', stopped: 'shutdown', how: 'shutdown' },
  ] as const)(
    'AC3: stops for $name with one interrupt and no signal, keeping the result’s totals',
    async ({ stopped, how }) => {
      const { input, deps, runDir } = setUp(EXITS)
      const controller = new AbortController()
      const running = runProcess(input, {
        ...deps,
        claudeBin: nodeStandIn(ANSWERS_INTERRUPT),
        ...(how === 'marker' ? {} : { [how]: controller.signal }),
      })
      while (!existsSync(join(runDir, 'ready'))) await new Promise((done) => setTimeout(done, 20))
      if (how === 'marker') writeFileSync(join(runDir, 'paused'), '')
      else controller.abort()
      const result = await running
      expect(result).toMatchObject({ stopped, interrupted: true })
      const lines = readFileSync(join(runDir, 'stdin.ndjson'), 'utf8').trim().split('\n')
      expect(lines.filter((line) => line.includes('"interrupt"'))).toHaveLength(1)
      expect(existsSync(join(runDir, 'signalled'))).toBe(false)
      expect(result.normalizer.result).toMatchObject({ isError: true, turns: 2 })
      expect(result.normalizer.totals()).not.toBeNull()
    },
  )

  it('AC4: ends a process that ignores the interrupt, and its child, once the grace is over', async () => {
    const { input, deps, runDir } = setUp(EXITS)
    const controller = new AbortController()
    const running = runProcess(input, {
      ...deps,
      claudeBin: nodeStandIn(IGNORES_INTERRUPT),
      signal: controller.signal,
    })
    while (!existsSync(join(runDir, 'child.pid'))) await new Promise((done) => setTimeout(done, 20))
    const grandchild = Number(readFileSync(join(runDir, 'child.pid'), 'utf8'))
    const stoppedAt = Date.now()
    controller.abort()
    const result = await running
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(TIMING.stopGraceMs)
    expect(result).toMatchObject({ stopped: 'cancelled', interrupted: true })
    for (let i = 0; i < 100 && alive(grandchild); i++)
      await new Promise((done) => setTimeout(done, 50))
    expect(alive(grandchild)).toBe(false)
  })

  // The plan review's second blocker: a stop between the result and the exit writes nothing.
  it.each([
    { name: 'a pause', how: 'marker' },
    { name: 'a cancel', how: 'signal' },
    { name: 'the daemon stopping', how: 'shutdown' },
  ] as const)('sends no interrupt for $name after the result', async ({ how }) => {
    const { input, deps, runDir } = setUp(EXITS)
    const controller = new AbortController()
    const uncaught: unknown[] = []
    const record = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', record)
    try {
      const running = runProcess(input, {
        ...deps,
        claudeBin: nodeStandIn(LINGERS_AFTER_RESULT),
        ...(how === 'marker' ? {} : { [how]: controller.signal }),
      })
      while (!existsSync(join(runDir, 'answered')))
        await new Promise((done) => setTimeout(done, 20))
      if (how === 'marker') writeFileSync(join(runDir, 'paused'), '')
      else controller.abort()
      const result = await running
      expect(result.interrupted).toBe(false)
      const lines = readFileSync(join(runDir, 'stdin.ndjson'), 'utf8')
      expect(lines).not.toContain('"interrupt"')
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', record)
    }
  })

  it('removes a marker left from before, so a resumed process is not paused at once', async () => {
    const { input, deps, runDir } = setUp(EXITS)
    writeFileSync(join(runDir, 'paused'), '')
    expect(await runProcess({ ...input, resume: true }, deps)).toMatchObject({ stopped: 'no' })
  })

  it('ends a process its pid file names, when it is a claude process, before starting', async () => {
    const { input, deps, pidFile } = setUp(EXITS)
    // The runner knows its claude by the program's name on Windows, by the command line elsewhere.
    const sleeps = ['-e', 'setTimeout(() => {}, 30000)']
    const leftover = WINDOWS
      ? spawn(
          fakeProgram(mkdtempSync(join(tmpdir(), 'claude-')), 'claude', process.execPath, sleeps),
          [],
          {
            stdio: 'ignore',
          },
        )
      : spawn(process.execPath, [...sleeps, 'claude'], { stdio: 'ignore' })
    writeFileSync(pidFile, String(leftover.pid))
    await runProcess(input, deps)
    await new Promise((done) => setTimeout(done, 100))
    expect(alive(leftover.pid!)).toBe(false)
  })

  it('leaves alone a process its pid file names that is not claude', async () => {
    const { input, deps, pidFile } = setUp(EXITS)
    const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    })
    writeFileSync(pidFile, String(unrelated.pid))
    await runProcess(input, deps)
    expect(alive(unrelated.pid!)).toBe(true)
    unrelated.kill('SIGKILL')
  })
})

interface VersionRow {
  name: string
  /** The init line's `claude_code_version`, as JSON; undefined leaves the field out. */
  version: string | undefined
  allowUntested: boolean
  stopped: boolean
}
const VERSION_ROWS: VersionRow[] = [
  { name: 'untested 2.2.0', version: '"2.2.0"', allowUntested: false, stopped: true },
  { name: 'tested 2.1.332', version: '"2.1.332"', allowUntested: false, stopped: false },
  { name: 'no version', version: undefined, allowUntested: false, stopped: false },
  { name: 'a numeric version', version: '2', allowUntested: false, stopped: false },
  { name: '2.2.0 with untested allowed', version: '"2.2.0"', allowUntested: true, stopped: false },
]

describe('runProcess, the version check', () => {
  it.each(VERSION_ROWS)(
    'AC8/AC9: $name',
    async ({ version, allowUntested, stopped }) => {
      const init = `{ type: 'system', subtype: 'init', session_id: 's'${version === undefined ? '' : `, claude_code_version: ${version}`} }`
      const message =
        "{ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 1 } } } }, " +
        "{ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', usage: { input_tokens: 1, output_tokens: 2 } } }"
      const result =
        "{ type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0, modelUsage: {} }"
      // An untested process would, left alone, sleep 30 s and then print its result.
      const body = [
        "writeFileSync(dir + '/pid.txt', String(process.pid))",
        `const lines = [${init}, ${message}]`,
        "for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n')",
        stopped
          ? `setTimeout(() => process.stdout.write(JSON.stringify(${result}) + '\\n'), 30_000)`
          : `process.stdout.write(JSON.stringify(${result}) + '\\n')`,
      ].join('\n')
      const { input, deps, runDir, pidFile } = setUp(body)
      const sent: unknown[] = []
      const api = {
        sendEvents: async (_token: string, events: unknown[]) => {
          sent.push(...events)
          return 0
        },
      } as unknown as BoardApi
      const checked = {
        ...deps,
        allowUntested,
        sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 't'),
      }
      if (!stopped) {
        const done = await runProcess(input, checked)
        expect(done.normalizer.result).not.toBeNull()
        expect(sent.length).toBeGreaterThan(0)
        return
      }
      const failure = await runProcess(input, checked).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(failure).toBeInstanceOf(StartFailure)
      const { command, output } = failure as StartFailure
      expect(command).toBe(VERSION_CHECK_COMMAND)
      for (const text of ['2.2.0', '2.1', 'Settings']) expect(output).toContain(text)
      for (const text of ['CLAUDE_ALLOW_UNTESTED', 'restart']) expect(output).not.toContain(text)
      expect(alive(Number(readFileSync(join(runDir, 'pid.txt'), 'utf8')))).toBe(false)
      expect(sent).toEqual([])
      expect(existsSync(pidFile)).toBe(false)
    },
    15_000,
  )
})

const RESULT = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  result: 'done',
  session_id: '00000000-0000-4000-8000-000000000003',
  usage: { input_tokens: 10, output_tokens: 5 },
  total_cost_usd: 0.001,
})

/** Records its argv and every stdin line, answers the first with a result, exits when stdin ends. */
const RECORDS = `import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const dir = process.env.BOARD_RUN_DIR
writeFileSync(dir + '/argv.json', JSON.stringify(process.argv.slice(2)))
let first = true
createInterface({ input: process.stdin })
  .on('line', (line) => {
    appendFileSync(dir + '/stdin.ndjson', line + '\\n')
    if (first) process.stdout.write(${JSON.stringify(RESULT)} + '\\n')
    first = false
  })
  .on('close', () => {
    appendFileSync(dir + '/stdin.ndjson', 'END\\n')
    process.exit(0)
  })
`

/** Waits for the prompt, then answers an interrupt as Claude Code does; records any signal. */
const ANSWERS_INTERRUPT = `import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const dir = process.env.BOARD_RUN_DIR
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => writeFileSync(dir + '/signalled', signal))
let interrupted = false
createInterface({ input: process.stdin })
  .on('line', (line) => {
    appendFileSync(dir + '/stdin.ndjson', line + '\\n')
    const message = JSON.parse(line)
    if (message.type === 'user') writeFileSync(dir + '/ready', '')
    if (message.type === 'control_request' && message.request.subtype === 'interrupt') {
      interrupted = true
      process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } }) + '\\n')
      process.stdout.write(${JSON.stringify(
        JSON.stringify({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          num_turns: 2,
          session_id: '00000000-0000-4000-8000-000000000003',
          usage: { input_tokens: 10, output_tokens: 5 },
          modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 5, costUSD: 0.002 } },
          total_cost_usd: 0.002,
        }),
      )} + '\\n')
    }
  })
  .on('close', () => process.exit(interrupted ? 1 : 0))
`

/** Ignores the interrupt, with a child of its own whose pid it writes. */
const IGNORES_INTERRUPT = `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(process.env.BOARD_RUN_DIR + '/child.pid', String(child.pid))
process.stdin.resume()
setInterval(() => {}, 1000)
`

/** Writes its result at once, then stays 500 ms after stdin ends, recording stdin. */
const LINGERS_AFTER_RESULT = `import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const dir = process.env.BOARD_RUN_DIR
createInterface({ input: process.stdin })
  .on('line', (line) => {
    appendFileSync(dir + '/stdin.ndjson', line + '\\n')
    if (JSON.parse(line).type === 'user') {
      process.stdout.write(${JSON.stringify(RESULT)} + '\\n')
      writeFileSync(dir + '/answered', '')
    }
  })
  .on('close', () => setTimeout(() => process.exit(0), 500))
`

// AIDP-265 R1: the prompt on stdin, the agents in a file, and stdin ended after the result.
describe('runProcess and Claude Code’s stdin', () => {
  it.each([
    { name: 'a phase started', resume: false, flag: '--session-id' },
    { name: 'a phase resumed', resume: true, flag: '--resume' },
  ])('AC1: $name', async ({ resume, flag }) => {
    const { runDir, input, deps } = setUp(EXITS)
    const result = await runProcess(
      { ...input, resume, prompt: '<task>the prompt</task>' },
      { ...deps, claudeBin: nodeStandIn(RECORDS) },
    )
    const argv = JSON.parse(readFileSync(join(runDir, 'argv.json'), 'utf8')) as string[]
    const after = (name: string) => argv[argv.indexOf(name) + 1]
    expect(after('--input-format')).toBe('stream-json')
    expect(after(flag)).toBe(input.sessionId)
    expect(after('--agents')).toBe(join(runDir, 'agents.json'))
    expect(argv.join(' ')).not.toContain('the prompt')
    expect(argv.join(' ')).not.toContain(readFileSync(join(runDir, 'agents.json'), 'utf8'))
    const lines = readFileSync(join(runDir, 'stdin.ndjson'), 'utf8').trim().split('\n')
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      type: 'user',
      message: { role: 'user', content: '<task>the prompt</task>' },
    })
    // Ended after the result: nothing more was written, and the stand-in saw its stdin close.
    expect(lines.slice(1)).toEqual(['END'])
    expect(result).toMatchObject({ exitCode: 0, stopped: 'no', interrupted: false })
  })

  // The approval note's first point: a write to a stdin that is gone is recorded, never thrown.
  it.each([
    { name: 'a process that exits without reading stdin', body: EXITS },
    {
      name: 'a process that writes its result and exits before stdin is ended',
      body: `process.stdout.write(${JSON.stringify(RESULT)} + '\\n')`,
    },
  ])('$name ends as usual', async ({ body }) => {
    const { input, deps } = setUp(body)
    const uncaught: unknown[] = []
    const record = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', record)
    try {
      const result = await runProcess(input, deps)
      expect(result).toMatchObject({ exitCode: 0, stopped: 'no', interrupted: false })
      await new Promise((done) => setTimeout(done, 50))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', record)
    }
  })
})

/** A child that never started: no pid, an 'error' then a 'close' with the negative errno. */
function failingChild(code: string, errno: number): ChildProcess {
  const child = new EventEmitter() as ChildProcess
  Object.assign(child, {
    pid: undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  child.kill = () => true
  setImmediate(() => {
    child.emit('error', Object.assign(new Error(`spawn x ${code}`), { code }))
    child.emit('close', errno)
  })
  return child
}

interface StartRow {
  name: string
  /** The one OS the row holds on, where the others cannot make its failure. */
  only?: 'win32' | 'posix'
  claudeBin: () => string
  worktree: (fallback: string) => string
  spawnOverride?: () => ChildProcess
  code: string
  has: string[]
  hasNot: string[]
  endsWith: string
}

const missingDir = () => join(tmpdir(), `absent-${crypto.randomUUID()}`)
const notExecutable = () => {
  const path = standIn(EXITS)
  chmodSync(path, 0o644)
  return path
}
/** A `claude.exe` that is a text file, which Windows refuses to start. */
const notAProgram = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'claude-')), 'claude.exe')
  writeFileSync(path, '#!/bin/sh\n')
  return path
}

const ALL_START_ROWS: StartRow[] = [
  {
    name: 'absolute path missing',
    claudeBin: () => join(missingDir(), 'claude'),
    worktree: (w) => w,
    code: 'ENOENT',
    has: ['ENOENT', 'CLAUDE_BIN'],
    hasNot: ['PATH'],
    endsWith: 'then Resume',
  },
  {
    name: 'bare name not on PATH',
    claudeBin: () => `claude-absent-${crypto.randomUUID()}`,
    worktree: (w) => w,
    code: 'ENOENT',
    has: ['ENOENT', 'CLAUDE_BIN', 'PATH'],
    hasNot: [],
    endsWith: 'then Resume',
  },
  {
    name: 'worktree missing',
    claudeBin: () => standIn(EXITS),
    worktree: () => missingDir(),
    code: 'ENOENT',
    has: ['ENOENT', 'worktree is missing'],
    hasNot: ['CLAUDE_BIN', 'PATH'],
    endsWith: 'then Resume',
  },
  {
    name: 'not executable',
    only: 'posix',
    claudeBin: notExecutable,
    worktree: (w) => w,
    code: 'EACCES',
    has: ['EACCES', 'CLAUDE_BIN'],
    hasNot: ['PATH'],
    endsWith: 'then Resume',
  },
  {
    // Node throws at once, from spawn itself, rather than emitting the failure.
    name: 'not a program',
    only: 'win32',
    claudeBin: notAProgram,
    worktree: (w) => w,
    code: 'UNKNOWN',
    has: ['UNKNOWN', 'CLAUDE_BIN'],
    hasNot: ['PATH'],
    endsWith: 'then Resume',
  },
  {
    name: 'EMFILE',
    claudeBin: () => '/bin/claude',
    worktree: (w) => w,
    spawnOverride: () => failingChild('EMFILE', -24),
    code: 'EMFILE',
    has: ['EMFILE', 'Resume starts the process again'],
    hasNot: ['CLAUDE_BIN', 'PATH', 'worktree'],
    endsWith: 'Resume starts the process again',
  },
  {
    // The prompt goes to stdin (AIDP-265): a NUL fails the spawn only in an argument or the
    // working directory.
    name: 'NUL byte',
    claudeBin: () => standIn(EXITS),
    worktree: (w) => `${w}\0b`,
    code: 'ERR_INVALID_ARG_VALUE',
    has: ['ERR_INVALID_ARG_VALUE', 'Resume will retry the same arguments'],
    hasNot: ['CLAUDE_BIN', 'PATH', 'worktree'],
    endsWith: 'Resume will retry the same arguments',
  },
]
const START_ROWS = ALL_START_ROWS.filter(
  (row) => row.only === undefined || (row.only === 'win32') === WINDOWS,
)

describe('runProcess start failures', () => {
  it.each(START_ROWS)('AC1-6: $name', async (row) => {
    const { input, deps } = setUp(EXITS)
    const claudeBin = row.claudeBin()
    if (row.spawnOverride) mocked.override = row.spawnOverride
    const uncaught: unknown[] = []
    const record = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', record)
    try {
      const error = await runProcess(
        { ...input, worktree: row.worktree(input.worktree) },
        { ...deps, claudeBin },
      ).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(StartFailure)
      const failure = error as StartFailure
      expect(failure.command).toBe(claudeBin)
      expect(failure.output).toContain(row.code)
      for (const text of row.has) expect(failure.output).toContain(text)
      for (const text of row.hasNot) expect(failure.output).not.toContain(text)
      expect(failure.output.endsWith(row.endsWith)).toBe(true)
      await new Promise((done) => setTimeout(done, 20))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', record)
    }
  })

  it.each(START_ROWS.filter((row) => ['ENOENT', 'EACCES', 'UNKNOWN'].includes(row.code)))(
    'AC7: sends nothing after rejecting, $name',
    async (row) => {
      const { input, deps } = setUp(EXITS)
      const sent: unknown[] = []
      const sink = { send: async (events: unknown[]) => void sent.push(...events) }
      await expect(
        runProcess(
          { ...input, worktree: row.worktree(input.worktree) },
          { ...deps, sink: sink as unknown as typeof deps.sink, claudeBin: row.claudeBin() },
        ),
      ).rejects.toBeInstanceOf(StartFailure)
      const before = sent.length
      await new Promise((done) => setTimeout(done, 200))
      expect(sent.length).toBe(before)
    },
  )

  it('AC8: leaves no listener, timer or pid file behind', async () => {
    const { input, deps, runDir, pidFile } = setUp(EXITS)
    const signal = new AbortController().signal
    const shutdown = new AbortController().signal
    const timeouts = () =>
      process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    const before = timeouts()
    await expect(
      runProcess(input, { ...deps, claudeBin: join(missingDir(), 'claude'), signal, shutdown }),
    ).rejects.toBeInstanceOf(StartFailure)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(shutdown, 'abort')).toHaveLength(0)
    expect(timeouts()).toBeLessThanOrEqual(before)
    expect(existsSync(pidFile)).toBe(false)
    expect(existsSync(join(runDir, 'build-1.pid'))).toBe(false)
  })

  it('AC9: logs an error after the start and still returns the exit code', async () => {
    const { input, deps, runDir } = setUp('setTimeout(() => {}, 200)')
    mocked.override = (...args) => {
      const child = (spawn as (...a: unknown[]) => ChildProcess)(...args)
      setTimeout(() => child.emit('error', new Error('late kill failure')), 50)
      return child
    }
    const result = await runProcess(input, deps)
    expect(result.exitCode).toBe(0)
    expect(readFileSync(join(runDir, 'build-1.stderr.log'), 'utf8')).toContain('late kill failure')
  })
})

describe('the model of a help process', () => {
  const rows: {
    name: string
    helpMode: NonNullable<ProcessInput['helpMode']>
    resume: boolean
    model: string
    effort: string
  }[] = [
    { name: 'a suggest help', helpMode: 'suggest', resume: false, model: 'sonnet', effort: 'high' },
    {
      name: 'a resumed suggest help',
      helpMode: 'suggest',
      resume: true,
      model: 'sonnet',
      effort: 'high',
    },
    {
      name: 'an explain help',
      helpMode: 'explain',
      resume: false,
      model: 'sonnet',
      effort: 'high',
    },
    {
      name: 'a code_review help',
      helpMode: 'code_review',
      resume: false,
      model: 'opus',
      effort: 'high',
    },
    {
      name: 'a resumed code_review help',
      helpMode: 'code_review',
      resume: true,
      model: 'opus',
      effort: 'high',
    },
  ]
  it.each(rows)('AC2: starts $name on $model at $effort effort', async (row) => {
    const { input, deps } = setUp('exit 0')
    let args: string[] = []
    mocked.override = (...a) => {
      args = a[1] as string[]
      return (spawn as (...x: unknown[]) => ChildProcess)(...a)
    }
    await runProcess({ ...input, phase: 'help', helpMode: row.helpMode, resume: row.resume }, deps)
    const after = (flag: string) => args[args.indexOf(flag) + 1]
    expect(after('--model')).toBe(row.model)
    expect(after('--effort')).toBe(row.effort)
  })

  it('AC2: a help with no mode keeps the phase’s own model', async () => {
    const { input, deps } = setUp('exit 0')
    let args: string[] = []
    mocked.override = (...a) => {
      args = a[1] as string[]
      return (spawn as (...x: unknown[]) => ChildProcess)(...a)
    }
    await runProcess({ ...input, phase: 'help' }, deps)
    expect(args[args.indexOf('--model') + 1]).toBe(PHASES.help.model)
  })
})

// The context ceiling: a Build process ends at a clean commit once a message's context crossed it.
describe('the context ceiling', () => {
  // The stand-ins are JavaScript, run by Node on every OS: each line below is one statement.
  const sh = (o: object) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(o)}\n`)})`
  const message = (context: number, stop: string) =>
    [
      sh({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { model: 'm', usage: {} } },
      }),
      sh({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_delta',
          delta: { stop_reason: stop },
          usage: { input_tokens: context },
        },
      }),
    ].join('\n')
  const said = (text: string) =>
    sh({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { model: 'm', content: [{ type: 'text', text }] },
    })
  /** The stand-in waits for the runner's nth check: a handshake, never a sleep to a threshold. */
  const waitRead = (n: number) =>
    `while (!fs.existsSync(dir + '/read-${n}')) await new Promise((r) => setTimeout(r, 10))`
  const COMMIT =
    "{ const g = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim(); g('update-ref', 'HEAD', g('commit-tree', g('rev-parse', 'HEAD^{tree}'), '-p', 'HEAD', '-m', 'work')) }"
  const IDENTITY = [
    "const fs = await import('node:fs')",
    "const { execFileSync } = await import('node:child_process')",
    "Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' })",
  ].join('\n')
  const NO_TERM = "process.on('SIGTERM', () => {})"
  const FINISH = "writeFileSync(dir + '/finished', '')"
  const SLEEP_30S = 'await new Promise((r) => setTimeout(r, 30_000))'
  const head = (cwd: string) =>
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()

  function ceilingSetUp(body: string, overrides: Partial<ProcessInput> = {}) {
    useTestGitIdentity()
    const { repo } = targetRepository()
    const set = setUp(`${IDENTITY}\n${body}`)
    const calls: { args: string[]; cwd: string | undefined }[] = []
    let reads = 0
    const ceilingExec: Exec = async (cmd, args, options) => {
      calls.push({ args, cwd: options?.cwd })
      const out = await realExec(cmd, args, options)
      if (args.includes('status')) {
        reads += 1
        writeFileSync(join(set.runDir, `read-${reads}`), '')
      }
      return out
    }
    const input = { ...set.input, worktree: repo, ...overrides }
    const deps = { ...set.deps, contextCeiling: 150_000, ceilingExec }
    return { ...set, repo, input, deps, calls }
  }
  const waitFor = async (file: string) => {
    while (!existsSync(file)) await new Promise((done) => setTimeout(done, 10))
  }

  it('AC4: ends at a commit after the crossing, as a ceiling stop', async () => {
    const { input, deps, repo } = ceilingSetUp(
      [
        message(60_000, 'tool_use'),
        message(160_000, 'tool_use'),
        said('last words'),
        waitRead(1),
        COMMIT,
        message(170_000, 'tool_use'),
        SLEEP_30S,
      ].join('\n'),
    )
    const before = head(repo)
    const result = await runProcess(input, deps)
    expect(result).toMatchObject({ stopped: 'ceiling', interrupted: true })
    expect(result.ceiling).toEqual({
      context: 170_000,
      reference: before,
      head: head(repo),
      lastText: 'last words',
    })
    expect(head(repo)).not.toBe(before)
  })

  const STAYS: [string, string[]][] = [
    ['no commit after the crossing', [message(170_000, 'tool_use')]],
    ['a commit followed by an end_turn message', [COMMIT, message(170_000, 'end_turn')]],
    [
      'a commit with a builder path left uncommitted',
      ["writeFileSync('dirty.txt', 'x\\n')", COMMIT, message(170_000, 'tool_use')],
    ],
  ]
  it.each(STAYS)('AC5: %s leaves the process running', async (_name, lines) => {
    const { input, deps, runDir } = ceilingSetUp(
      [message(160_000, 'tool_use'), waitRead(1), ...lines, waitRead(2), FINISH].join('\n'),
    )
    const result = await runProcess(input, deps)
    expect(result).toMatchObject({ stopped: 'no', interrupted: false, ceiling: null })
    expect(existsSync(join(runDir, 'finished'))).toBe(true)
  })

  it('AC5: a path listed in excluded-paths.json does not hold the process', async () => {
    const { input, deps, runDir } = ceilingSetUp(
      [
        message(160_000, 'tool_use'),
        waitRead(1),
        "writeFileSync('setup.log', 'x\\n')",
        COMMIT,
        message(170_000, 'tool_use'),
        SLEEP_30S,
      ].join('\n'),
    )
    writeExcluded(runDir, ['setup.log'])
    expect(await runProcess(input, deps)).toMatchObject({ stopped: 'ceiling' })
  })

  it.each(['plan', 'verify'] as const)('AC6: a %s process is never ended by it', async (phase) => {
    const { input, deps, runDir, calls } = ceilingSetUp(
      [message(160_000, 'tool_use'), COMMIT, message(170_000, 'tool_use'), FINISH].join('\n'),
      { phase },
    )
    const result = await runProcess(input, deps)
    expect(result).toMatchObject({ stopped: 'no', interrupted: false })
    expect(existsSync(join(runDir, 'finished'))).toBe(true)
    expect(calls).toEqual([])
  })

  it('AC6: no ceiling given, the process behaves as before', async () => {
    const { input, deps, calls } = ceilingSetUp(
      [message(160_000, 'tool_use'), COMMIT, message(170_000, 'tool_use'), 'process.exit(0)'].join(
        '\n',
      ),
    )
    const { contextCeiling: _ignored, ...without } = deps
    expect(await runProcess(input, without)).toMatchObject({ stopped: 'no' })
    expect(calls).toEqual([])
  })

  it('AC7: a resumed process above the ceiling ends at its next clean commit', async () => {
    const { input, deps } = ceilingSetUp(
      [
        message(200_000, 'tool_use'),
        waitRead(1),
        COMMIT,
        message(201_000, 'tool_use'),
        SLEEP_30S,
      ].join('\n'),
      { resume: true },
    )
    const result = await runProcess(input, deps)
    expect(result).toMatchObject({ stopped: 'ceiling' })
    expect(result.ceiling?.context).toBe(201_000)
  })

  it('AC8: reads without a lock while the stand-in holds index.lock', async () => {
    const { input, deps, repo, calls } = ceilingSetUp(
      [
        "writeFileSync('.git/index.lock', '')",
        message(160_000, 'tool_use'),
        waitRead(1),
        COMMIT,
        message(170_000, 'tool_use'),
        SLEEP_30S,
      ].join('\n'),
    )
    const indexFile = join(repo, '.git', 'index')
    const indexBefore = readFileSync(indexFile)
    const staged = () => execFileSync('git', ['ls-files', '-s'], { cwd: repo, encoding: 'utf8' })
    const stagedBefore = staged()
    try {
      const result = await runProcess(input, deps)
      expect(result).toMatchObject({ stopped: 'ceiling' })
      expect(result.ceiling?.head).toBe(head(repo))
      // The exact commands: the runner's reads take no lock, so the builder's own git never meets one.
      expect(calls.map((c) => c.args)).toEqual([
        ['rev-parse', 'HEAD'],
        ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'],
        ['rev-parse', 'HEAD'],
        ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'],
      ])
      expect(calls.every((c) => c.cwd === repo)).toBe(true)
      expect(readFileSync(indexFile).equals(indexBefore)).toBe(true)
      expect(staged()).toBe(stagedBefore)
    } finally {
      rmSync(join(repo, '.git', 'index.lock'), { force: true })
    }
  })

  // The stand-in reads no interrupt and ignores SIGTERM, so the ceiling stop lingers until its
  // tree is ended while the test acts.
  const LINGERS = (n: number) => [
    NO_TERM,
    message(160_000, 'tool_use'),
    waitRead(1),
    COMMIT,
    message(170_000, 'tool_use'),
    `writeFileSync(dir + '/ceiling-sent-${n}', '')`,
    SLEEP_30S,
  ]
  const OVERRIDES = [
    ['a cancel', 'cancelled'],
    ['the daemon stopping', 'shutdown'],
    ['a pause marker', 'paused'],
    ['the heartbeat’s pause', 'paused'],
  ] as const
  it.each(OVERRIDES)('AC9: %s during a ceiling stop reports %s', async (name, stopped) => {
    const { input, deps, runDir } = ceilingSetUp(LINGERS(2).join('\n'))
    const cancel = new AbortController()
    const shutdown = new AbortController()
    let asked = false
    const running = runProcess(input, {
      ...deps,
      signal: cancel.signal,
      shutdown: shutdown.signal,
      pauseRequested: () => asked,
    })
    await waitFor(join(runDir, 'read-2'))
    if (name === 'a cancel') cancel.abort()
    if (name === 'the daemon stopping') shutdown.abort()
    if (name === 'a pause marker') writeFileSync(join(runDir, 'paused'), '')
    if (name === 'the heartbeat’s pause') asked = true
    expect(await running).toMatchObject({ stopped, interrupted: true })
  })
})
