import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BoardApi } from '../../src/api.js'
import { runnerCode } from '../../src/fingerprint.js'
import type { RunnerEvent } from '../../src/contract.js'
import {
  continuePhase,
  restartPhase,
  rolloverPhase,
  runPhase,
  startPhase,
  type PhaseDeps,
  type PhaseRecord,
} from '../../src/phases/phase.js'
import { StartFailure } from '../../src/phases/process.js'
import { CODE_MOVED_MARKER, prepareRunDir } from '../../src/phases/run-dir.js'
import { EventSink } from '../../src/sink.js'
import { nodeProgram, scriptProgram } from '../fake/programs.js'

const FIXTURE = join(import.meta.dirname, '../fixtures/stream/plain.ndjson')
const REPLAY = join(import.meta.dirname, '../fake/stream-replay.ts')
const claudeDir = () => mkdtempSync(join(tmpdir(), 'claude-'))

/** The replay standing in for `claude`, given `extra`'s words as flags after its own. */
function fakeClaude(extra: string): string {
  const words = extra.split(' ').filter((word) => word !== '')
  return nodeProgram(claudeDir(), 'claude', REPLAY, FIXTURE, ...words)
}

/**
 * A stand-in that runs `first`, then the replay as its child, sharing its stdio and exit code.
 * tsx's loader goes in as the URL Node resolves it to: a Windows path there is refused.
 */
function replayAfter(first: string): string {
  const command = [process.execPath, '--import', import.meta.resolve('tsx'), REPLAY, FIXTURE]
  return scriptProgram(
    claudeDir(),
    'claude',
    [
      "import { spawnSync } from 'node:child_process'",
      "import { writeFileSync } from 'node:fs'",
      first,
      `const [node, ...args] = ${JSON.stringify(command)}`,
      "const replay = spawnSync(node, [...args, ...process.argv.slice(2)], { stdio: 'inherit' })",
      'process.exit(replay.status ?? 1)',
      '',
    ].join('\n'),
  )
}

function recordingApi() {
  const events: RunnerEvent[] = []
  const tokens: string[] = []
  const api = {
    issueToken: async () => {
      tokens.push(`t${tokens.length}`)
      return tokens.at(-1)!
    },
    retire: async () => undefined,
    sendEvents: async (_t: string, batch: RunnerEvent[]) => {
      events.push(...batch)
      return batch.length
    },
  } as unknown as BoardApi
  return { api, events }
}

async function phase(extra = '') {
  const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
  prepareRunDir(runDir)
  const { api, events } = recordingApi()
  const token = 'carry-token'
  const result = await runPhase(
    {
      runId: '00000000-0000-4000-8000-000000000001',
      phase: 'plan',
      attempt: 1,
      handoff: '<task/>',
      worktree: tmpdir(),
      runDir,
      budgetUsd: null,
    },
    {
      api,
      sink: new EventSink(api, join(runDir, 'events.ndjson'), () => token),
      claudeBin: fakeClaude(extra),
      boardUrl: 'http://127.0.0.1:1',
      runnerCode: runnerCode(),
      allowUntested: false,
    },
  )
  return { result, events, runDir }
}

describe('prepareRunDir', () => {
  it('turns off Claude Code’s commit and pull request attribution', () => {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const settings = JSON.parse(readFileSync(join(runDir, 'settings.json'), 'utf8'))
    expect(settings.attribution).toEqual({ commit: '', pr: '' })
  })
})

describe('runPhase', () => {
  it('reports the phase’s start, its usage and its end with Claude Code’s own cost', async () => {
    const { result, events } = await phase()
    expect(result.ok).toBe(true)
    expect(events[0]).toMatchObject({
      type: 'phase_start',
      agent: 'planner',
      model: 'sonnet',
      payload: { name: 'plan', attempt: 1 },
    })
    expect(events.filter((e) => e.type === 'message').length).toBeGreaterThan(0)
    const end = events.at(-1)!
    expect(end).toMatchObject({
      type: 'phase_end',
      payload: { status: 'succeeded', session_id: result.sessionId },
    })
    expect(
      Object.values(end.payload.reported_cost as Record<string, number>).every((usd) => usd > 0),
    ).toBe(true)
  })

  // Review Focus 2.
  it('keeps going past a line that is not JSON, and keeps the line', async () => {
    const { result, runDir } = await phase('--noise')
    expect(result.ok).toBe(true)
    expect(readFileSync(join(runDir, 'plan-1.stdout-noise.log'), 'utf8')).toContain(
      'Warning: something the CLI says',
    )
  })

  it('fails the phase on a non-zero exit, with the end of stderr', async () => {
    const { result, events } = await phase('--exit 3')
    expect(result.ok).toBe(false)
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      payload: { exit_code: 3, stderr_tail: expect.stringContaining('a line on stderr') },
    })
    expect(events.at(-1)).toMatchObject({ type: 'phase_end', payload: { status: 'failed' } })
  })
})

// AC3: the sink's token is carry's alone. Bringing `setToken` back makes this directive unused.
// @ts-expect-error `setToken` is not part of `PhaseDeps`
type NoSetToken = PhaseDeps['setToken']

describe('the sink’s token', () => {
  const RUN = '00000000-0000-4000-8000-000000000001'
  const record: PhaseRecord = {
    runId: RUN,
    phaseId: '00000000-0000-4000-8000-0000000000aa',
    phase: 'plan',
    attempt: 1,
    sessionId: '00000000-0000-4000-8000-0000000000bb',
    baseline: {},
    reported: {},
    interrupted: false,
    summary: '',
  }
  const starts: {
    name: string
    run: (
      deps: PhaseDeps,
      input: { worktree: string; runDir: string; budgetUsd: null },
    ) => Promise<unknown>
  }[] = [
    {
      name: 'startPhase',
      run: (deps, io) =>
        startPhase({ runId: RUN, phase: 'plan', attempt: 1, handoff: '<task/>', ...io }, deps),
    },
    { name: 'continuePhase', run: (deps, io) => continuePhase(record, 'go on', io, deps) },
    { name: 'restartPhase', run: (deps, io) => restartPhase(record, '<task/>', io, deps) },
  ]

  it.each(starts)('$name sends every event with the sink’s token', async ({ run }) => {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const sent: string[] = []
    const issued: string[] = []
    const retired: string[] = []
    const api = {
      issueToken: async () => {
        issued.push(`step-${issued.length}`)
        return issued.at(-1)!
      },
      retire: async (t: string) => {
        retired.push(t)
      },
      sendEvents: async (t: string, batch: RunnerEvent[]) => {
        sent.push(t)
        return batch.length
      },
    } as unknown as BoardApi
    const envFile = join(runDir, 'env-token')
    const claude = replayAfter(
      `writeFileSync(${JSON.stringify(envFile)}, process.env.BOARD_RUN_TOKEN ?? '')`,
    )

    await run(
      {
        api,
        sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 'T'),
        claudeBin: claude,
        boardUrl: 'http://127.0.0.1:1',
        runnerCode: runnerCode(),
        allowUntested: false,
      },
      { worktree: tmpdir(), runDir, budgetUsd: null },
    )

    expect(sent.length).toBeGreaterThan(0)
    expect(new Set(sent)).toEqual(new Set(['T']))
    const processToken = readFileSync(envFile, 'utf8')
    expect(processToken).not.toBe('T')
    expect(issued).toEqual([processToken])
    expect(retired).toEqual([processToken])
  })
})

describe('the base commits of a phase_start', () => {
  const RUN = '00000000-0000-4000-8000-000000000001'
  const C1 = 'a'.repeat(40)
  const C2 = 'b'.repeat(40)
  const record: PhaseRecord = {
    runId: RUN,
    phaseId: '00000000-0000-4000-8000-0000000000aa',
    phase: 'build',
    attempt: 1,
    sessionId: '00000000-0000-4000-8000-0000000000bb',
    baseline: {},
    reported: {},
    interrupted: false,
    summary: '',
  }
  type Io = { worktree: string; runDir: string; budgetUsd: null }
  const FUNCTIONS: {
    name: string
    /** How many phase_start events it sends. */
    starts: number
    run: (deps: PhaseDeps, io: Io, commits?: string[]) => Promise<unknown>
  }[] = [
    {
      name: 'startPhase',
      starts: 1,
      run: (deps, io, commits) =>
        startPhase(
          { runId: RUN, phase: 'build', attempt: 1, handoff: '<task/>', ...io },
          deps,
          {},
          commits,
        ),
    },
    {
      name: 'continuePhase',
      starts: 1,
      run: (deps, io, commits) => continuePhase(record, 'go on', io, deps, commits),
    },
    {
      name: 'restartPhase',
      starts: 2,
      run: (deps, io, commits) => restartPhase(record, '<task/>', io, deps, commits),
    },
  ]
  const ROWS = FUNCTIONS.flatMap((f) => [
    { ...f, label: 'two commits', commits: [C1, C2] as string[] | undefined },
    { ...f, label: 'no commits', commits: undefined },
  ])

  it.each(ROWS)('$name given $label', async ({ run, starts, commits }) => {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const { api, events } = recordingApi()
    await run(
      {
        api,
        sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 'T'),
        claudeBin: fakeClaude(''),
        boardUrl: 'http://127.0.0.1:1',
        runnerCode: runnerCode(),
        allowUntested: false,
      },
      { worktree: tmpdir(), runDir, budgetUsd: null },
      commits,
    )
    const sent = events.filter((e) => e.type === 'phase_start')
    expect(sent).toHaveLength(starts)
    for (const e of sent) {
      if (commits === undefined) expect('base_commits' in e.payload).toBe(false)
      else expect(e.payload.base_commits).toEqual(commits)
    }
  })
})

describe('the worktree path of a spec phase_start', () => {
  const RUN = '00000000-0000-4000-8000-000000000001'
  type Io = { worktree: string; runDir: string; budgetUsd: null }
  const recordOf = (phase: 'spec' | 'build'): PhaseRecord => ({
    runId: RUN,
    phaseId: '00000000-0000-4000-8000-0000000000aa',
    phase,
    attempt: 1,
    sessionId: '00000000-0000-4000-8000-0000000000bb',
    baseline: {},
    reported: {},
    interrupted: false,
    summary: '',
  })
  const FUNCTIONS: {
    name: string
    starts: number
    run: (phase: 'spec' | 'build', deps: PhaseDeps, io: Io) => Promise<unknown>
  }[] = [
    {
      name: 'startPhase',
      starts: 1,
      run: (phase, deps, io) =>
        startPhase({ runId: RUN, phase, attempt: 1, handoff: '<task/>', ...io }, deps),
    },
    {
      name: 'continuePhase',
      starts: 1,
      run: (phase, deps, io) => continuePhase(recordOf(phase), 'go on', io, deps),
    },
    {
      name: 'restartPhase',
      starts: 2,
      run: (phase, deps, io) => restartPhase(recordOf(phase), '<task/>', io, deps),
    },
    {
      name: 'rolloverPhase',
      starts: 1,
      run: (phase, deps, io) => rolloverPhase(recordOf(phase), '<task/>', io, deps),
    },
  ]
  const ROWS = FUNCTIONS.flatMap((f) => [
    { ...f, phase: 'spec' as const },
    { ...f, phase: 'build' as const },
  ])

  it.each(ROWS)('$name on a $phase phase', async ({ run, starts, phase }) => {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const worktree = mkdtempSync(join(tmpdir(), 'worktree-'))
    const { api, events } = recordingApi()
    await run(
      phase,
      {
        api,
        sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 'T'),
        claudeBin: fakeClaude(''),
        boardUrl: 'http://127.0.0.1:1',
        runnerCode: runnerCode(),
        allowUntested: false,
      },
      { worktree, runDir, budgetUsd: null },
    )
    const sent = events.filter((e) => e.type === 'phase_start')
    expect(sent).toHaveLength(starts)
    for (const e of sent) {
      if (phase === 'spec') expect(e.payload.worktree_path).toBe(worktree)
      else expect('worktree_path' in e.payload).toBe(false)
    }
  })
})

// The plan review's first blocker: an interrupt before the first reply gives a result that looks
// like a missing session (`error_during_execution`, 0 turns). A stopped phase is never one.
describe('a resumed phase stopped before its first reply', () => {
  const STOPPED_EARLY = `import { createInterface } from 'node:readline'
createInterface({ input: process.stdin })
  .on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type === 'control_request')
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: '00000000-0000-4000-8000-0000000000bb', usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }) + '\\n')
  })
  .on('close', () => process.exit(1))
`
  it.each([
    { name: 'a daemon stop', key: 'shutdown', stopped: 'shutdown' },
    { name: 'a cancel', key: 'signal', stopped: 'cancelled' },
  ] as const)('$name is not a missing session, and keeps the summary', async ({ key, stopped }) => {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const { api } = recordingApi()
    const claude = scriptProgram(claudeDir(), 'claude', STOPPED_EARLY)
    const controller = new AbortController()
    controller.abort()
    const record: PhaseRecord = {
      runId: '00000000-0000-4000-8000-000000000001',
      phaseId: '00000000-0000-4000-8000-0000000000aa',
      phase: 'plan',
      attempt: 1,
      sessionId: '00000000-0000-4000-8000-0000000000bb',
      baseline: {},
      reported: {},
      interrupted: false,
      summary: 'the earlier summary',
    }
    const result = await continuePhase(
      record,
      'go on',
      { worktree: tmpdir(), runDir, budgetUsd: null },
      {
        api,
        sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 't'),
        claudeBin: claude,
        boardUrl: 'http://127.0.0.1:1',
        runnerCode: runnerCode(),
        allowUntested: false,
        [key]: controller.signal,
        timing: { pauseGraceMs: 200, stopGraceMs: 2_000, markerPollMs: 20 },
      },
    )
    expect(result).toMatchObject({ stopped, sessionGone: false })
    expect(result.record).toMatchObject({ interrupted: true, summary: 'the earlier summary' })
  })
})

describe('startPhase with a binary that does not exist', () => {
  it('AC10: rejects with the start failure and retires the token it issued', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const retired: string[] = []
    const api = {
      issueToken: async () => 'issued-token',
      retire: async (token: string) => void retired.push(token),
      sendEvents: async (_t: string, batch: RunnerEvent[]) => batch.length,
    } as unknown as BoardApi
    const missing = join(tmpdir(), `absent-${crypto.randomUUID()}`, 'claude')
    await expect(
      startPhase(
        {
          runId: '00000000-0000-4000-8000-000000000001',
          phase: 'plan',
          attempt: 1,
          handoff: '<task/>',
          worktree: tmpdir(),
          runDir,
          budgetUsd: null,
        },
        {
          api,
          sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 't'),
          claudeBin: missing,
          boardUrl: 'http://127.0.0.1:1',
          runnerCode: runnerCode(),
          allowUntested: false,
        },
      ),
    ).rejects.toBeInstanceOf(StartFailure)
    expect(retired).toEqual(['issued-token'])
  })
})

// R5, R6: the real step() against the fake claude, with the fingerprint moving.
describe('a phase when the runner code moves', () => {
  function setUp() {
    const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
    prepareRunDir(runDir)
    const { api, events } = recordingApi()
    const spawned = join(runDir, 'spawned')
    const claude = replayAfter(`writeFileSync(${JSON.stringify(spawned)}, '')`)
    const input = {
      runId: '00000000-0000-4000-8000-000000000001',
      phase: 'plan' as const,
      attempt: 1,
      handoff: '<task/>',
      worktree: tmpdir(),
      runDir,
      budgetUsd: null,
    }
    const deps = (reads: string[]): PhaseDeps => ({
      api,
      sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 't'),
      claudeBin: claude,
      boardUrl: 'http://127.0.0.1:1',
      runnerCode: 'start',
      allowUntested: false,
      currentCode: () => {
        const value = reads.shift() ?? reads.at(-1) ?? 'start'
        if (value === UNREADABLE) throw new Error('ENOENT: no such file or directory')
        return value
      },
    })
    return { runDir, input, deps, spawned }
  }

  // A read that fails, as one does when a pull removes a file mid-read, counts as moved code: the
  // run is blocked, so Resume continues it, rather than failed.
  const UNREADABLE = 'unreadable'
  const READS = [
    { name: 'the code moved', read: 'moved' },
    { name: 'the fingerprint could not be read', read: UNREADABLE },
  ]

  it.each(READS)('starts no process and writes the marker when, before it, $name', async (row) => {
    const { runDir, input, deps, spawned } = setUp()
    const failure = await startPhase(input, deps([row.read])).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(StartFailure)
    expect(failure).toMatchObject({ command: 'runner code check' })
    expect(existsSync(spawned)).toBe(false)
    expect(existsSync(join(runDir, CODE_MOVED_MARKER))).toBe(true)
  })

  it.each(READS)(
    'sets codeMoved and writes the marker when, after the process, $name',
    async (row) => {
      const { runDir, input, deps } = setUp()
      const result = await startPhase(input, deps(['start', row.read]))
      expect(result.codeMoved).toBe(true)
      expect(existsSync(join(runDir, CODE_MOVED_MARKER))).toBe(true)
    },
  )

  it('leaves codeMoved unset when the code did not move', async () => {
    const { runDir, input, deps } = setUp()
    const result = await startPhase(input, deps(['start']))
    expect(result.codeMoved).toBeUndefined()
    expect(existsSync(join(runDir, CODE_MOVED_MARKER))).toBe(false)
  })
})
