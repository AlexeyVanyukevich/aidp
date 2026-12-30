import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Checkpoint, RunWork, Work } from '../../src/contract.js'
import type { Git } from '../../src/git.js'
import { carryOut } from '../../src/delivery.js'
import {
  StartFailure,
  untestedVersionOutput,
  VERSION_CHECK_COMMAND,
} from '../../src/phases/process.js'
import { rephraseDescription } from '../../src/rephrase.js'
import { readUndone } from '../../src/phases/run-dir.js'
import { RUN as HARNESS_RUN, START, checkpoint, harness, resume, withPlan } from './run-harness.js'
import {
  baseMovedNote,
  End,
  Release,
  runPaths,
  runSteps,
  stateOf,
  type RunDeps,
} from '../../src/run-steps.js'

const RUN = { id: 'run-1', project: { key: 'PAY' } } as RunWork
const at = (stage: Checkpoint['stage'], session: Checkpoint['session']): Checkpoint => ({
  stage,
  attempt: 1,
  phase_id: session === null ? null : 'phase-1',
  session,
  head: null,
  plan_artifact_id: null,
  failing_report_id: null,
})
const INTERRUPTED_TEXT = 'You were interrupted. Continue from where you stopped.'
const SESSION = { id: 'session-1', baseline: {}, reported: {} }

// Where a resume starts: a phase stage with its session continues that phase; any other stage
// reruns its step (slice 2 spec, §6), a spec run's Spec stage among the phases (slice 3, §5).
describe('stateOf', () => {
  it.each<[string, Checkpoint, string | null]>([
    ['a spec run in its Spec phase', at('spec', SESSION), 'spec'],
    ['a delivery run in Build', at('build', SESSION), 'build'],
    ['a spec run preparing its worktree', at('prepare', null), null],
    ['a delivery run between its tests', at('tests', null), null],
  ])('resumes %s', (_name, checkpoint, phase) => {
    const state = stateOf({
      kind: 'resume',
      run: RUN,
      checkpoint,
      message: 'answers',
      allowed_files: [],
    })
    expect(state.phase?.phase ?? null).toBe(phase)
    expect(state.stage).toBe(checkpoint.stage)
    expect(state.message).toBe('answers')
  })
})

// A run's linked checkouts go with its worktree when it ends, and stay when it is released.
describe('carry and the linked checkouts', () => {
  async function ended(how: () => Promise<{ outcome: string; extra: Record<string, unknown> }>) {
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    const { worktree, runDir, linked } = runPaths(home, RUN.id)
    const path = join(linked, 'ZLC')
    mkdirSync(path, { recursive: true })
    mkdirSync(runDir, { recursive: true })
    writeFileSync(
      join(runDir, 'linked.json'),
      JSON.stringify([{ key: 'ZLC', repo_path: '/zlc', path }]),
    )
    const removed: string[] = []
    const deps = {
      api: { issueToken: async () => 't' },
      git: {
        removeWorktree: async (repo: string, dir: string) => {
          removed.push(`${repo} ${dir}`)
        },
        pruneWorktrees: async () => undefined,
      } as unknown as Git,
      sink: { send: async () => undefined },
      setToken: () => undefined,
      config: { home },
    } as unknown as RunDeps
    const realPath = realpathSync.native(path)
    const steps = runSteps({ kind: 'start', run: RUN }, deps, { worktree, runDir, budgetUsd: null })
    const outcome = await steps.carry({ repo: '/repo', branch: null }, how as never)
    return { outcome, removed, worktree, path, realPath, linked }
  }

  it.each<[string, () => Promise<{ outcome: string; extra: Record<string, unknown> }>, string]>([
    ['succeeds', async () => ({ outcome: 'review', extra: {} }), 'review'],
    ['fails', async () => Promise.reject(new End('failed', 'x')), 'failed'],
    ['is cancelled', async () => Promise.reject(new End('cancelled', 'x')), 'cancelled'],
  ])('removes the checkout and its directory when the run %s', async (_name, how, outcome) => {
    const result = await ended(how)
    expect(result.outcome).toBe(outcome)
    expect(result.removed).toContain(`/zlc ${result.realPath}`)
    expect(existsSync(result.linked)).toBe(false)
  })

  it('keeps the checkout when the run is released', async () => {
    const result = await ended(async () => Promise.reject(new Release()))
    expect(result.outcome).toBe('released')
    expect(result.removed).toEqual([])
    expect(existsSync(result.path)).toBe(true)
  })
})

const MANY = Array.from({ length: 103 }, (_, i) => `p${String(i).padStart(3, '0')}.ts`)
const PLAN_LAST =
  'Check your plan against these changes, and save a revised plan with save_plan if the plan changes.'
const SPEC_LAST =
  'Check your questions and your draft against these changes, and save the spec again with save_spec if it changes.'

interface NoteRow {
  name: string
  phase: 'plan' | 'spec'
  commits: number
  paths: string[]
  expected: string
}
const NOTE_ROWS: NoteRow[] = [
  {
    name: 'plan, one commit',
    phase: 'plan',
    commits: 1,
    paths: ['x.ts'],
    expected: [
      'The base branch moved while the run was paused. You last read the code at aaa; it is now at bbb, 1 commit later.',
      'Paths changed between them:',
      'x.ts',
      PLAN_LAST,
    ].join('\n'),
  },
  {
    name: 'spec, three commits',
    phase: 'spec',
    commits: 3,
    paths: ['a.ts', 'b.ts'],
    expected: [
      'The base branch moved while the run was paused. You last read the code at aaa; it is now at bbb, 3 commits later.',
      'Paths changed between them:',
      'a.ts',
      'b.ts',
      SPEC_LAST,
    ].join('\n'),
  },
  {
    name: 'plan, lists the first 100 paths then how many more',
    phase: 'plan',
    commits: 3,
    paths: MANY,
    expected: [
      'The base branch moved while the run was paused. You last read the code at aaa; it is now at bbb, 3 commits later.',
      'Paths changed between them:',
      ...MANY.slice(0, 100),
      'and 3 more',
      PLAN_LAST,
    ].join('\n'),
  },
  {
    name: 'spec, lists the first 100 paths then how many more',
    phase: 'spec',
    commits: 3,
    paths: MANY,
    expected: [
      'The base branch moved while the run was paused. You last read the code at aaa; it is now at bbb, 3 commits later.',
      'Paths changed between them:',
      ...MANY.slice(0, 100),
      'and 3 more',
      SPEC_LAST,
    ].join('\n'),
  },
]

describe('baseMovedNote', () => {
  it.each(NOTE_ROWS)('AC9: $name', ({ phase, commits, paths, expected }) => {
    expect(baseMovedNote(phase, { from: 'aaa', to: 'bbb', commits, paths })).toBe(expected)
  })
})

// R1, R3: setup records the merge-base it ran on; the tests stage undoes what the builder left.
describe('setup bookkeeping', () => {
  const MERGE_BASE = 'm'.repeat(40)
  const setupFile = (runDir: string) => join(runDir, 'setup-base.txt')

  function rig(
    o: {
      setupExit?: number
      uncommitted?: string[]
      excluded?: string[]
      stopping?: boolean
      /** What the setup command returns, over an exit of `setupExit` with nothing slept. */
      result?: { exitCode?: number | null; timedOut?: boolean; sleptMs?: number }
    } = {},
  ) {
    const shutdown = new AbortController()
    if (o.stopping === true) shutdown.abort()
    const signals: (AbortSignal | undefined)[] = []
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    const { worktree, runDir } = runPaths(home, RUN.id)
    mkdirSync(runDir, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    if (o.excluded !== undefined)
      writeFileSync(join(runDir, 'excluded-paths.json'), JSON.stringify(o.excluded))
    const events: { tool: string | null; target: string | null; payload: unknown }[] = []
    /** Each git undo's list of paths; undefined for an undo of every path. */
    const undone: (string[] | undefined)[] = []
    const deps = {
      api: { issueToken: async () => 't' },
      git: {
        mergeBase: async () => MERGE_BASE,
        fetchBase: async () => undefined,
        head: async () => 'h',
        undoUncommitted: async (_dir: string, _base: string, only?: string[]) => {
          undone.push(only)
        },
        fastForward: async () => undefined,
        changedPaths: async () => ({
          mergeBase: MERGE_BASE,
          committed: [],
          uncommitted: o.uncommitted ?? [],
        }),
        branchExists: async () => true,
        ignoredPaths: async () => [],
        prepareDetachedWorktree: async () => undefined,
        removeWorktree: async () => undefined,
        pruneWorktrees: async () => undefined,
      } as unknown as Git,
      sink: {
        send: async (batch: { tool: string | null; target: string | null; payload: unknown }[]) => {
          events.push(...batch)
        },
      },
      runTests: async (_command: string, _cwd: string, options: { signal?: AbortSignal }) => {
        signals.push(options.signal)
        return {
          exitCode: o.setupExit ?? 0,
          timedOut: false,
          output: '',
          truncated: false,
          durationMs: 1,
          sleptMs: 0,
          stopped: o.stopping === true,
          ...o.result,
        }
      },
      setToken: () => undefined,
      config: { home },
      shutdown: shutdown.signal,
    } as unknown as RunDeps
    const project = { ...RUN.project, test_timeout_seconds: 1800 }
    const run = { ...RUN, project }
    const steps = runSteps({ kind: 'start', run }, deps, { worktree, runDir, budgetUsd: null })
    return { steps, runDir, events, undone, signals, shutdown: shutdown.signal }
  }

  const FACTS = [
    {
      name: 'a timeout after a sleep',
      result: { exitCode: null, timedOut: true, sleptMs: 954_000 },
      said: { exit_code: null, timed_out: true, timeout_seconds: 1800, slept_ms: 954_000 },
    },
    {
      name: 'exit 1 with nothing slept',
      result: { exitCode: 1, timedOut: false, sleptMs: 0 },
      said: { exit_code: 1, timed_out: false, timeout_seconds: 1800, slept_ms: 0 },
    },
  ]
  it.each(FACTS)('AC5, AC6: setup sends what $name came to', async ({ result, said }) => {
    const r = rig({ result })
    await expect(r.steps.runSetup('npm ci', undefined, 'main')).rejects.toBeInstanceOf(Release)
    const event = r.events.find((e) => e.tool === 'setup_command')
    expect(event?.payload).toMatchObject({ slept_ms: said.slept_ms })
    const block = r.events.find((e) => (e.payload as { cause?: string }).cause === 'step_failed')
    expect(block?.payload).toMatchObject(said)
  })

  // AC9: setup that ends while the daemon stops, however it ended, is never judged.
  it.each([
    { name: 'killed by the stop', setupExit: 143 },
    { name: 'failing on its own as the stop arrives', setupExit: 1 },
    { name: 'passing', setupExit: 0 },
  ])('AC9: setup $name while the daemon stops blocks the run as stopped', async ({ setupExit }) => {
    const r = rig({ setupExit, stopping: true })
    await expect(r.steps.runSetup('npm ci', undefined, 'main')).rejects.toBeInstanceOf(Release)
    expect(r.events.some((e) => e.tool === 'setup_command')).toBe(false)
    const causes = r.events.map((e) => (e.payload as { cause?: string } | null)?.cause)
    expect(causes).toContain('runner_stopped')
    expect(causes).not.toContain('step_failed')
    expect(existsSync(setupFile(r.runDir))).toBe(false)
  })

  it('AC9: hands setup the daemon’s stop, so a stop ends its tree', async () => {
    const r = rig()
    await r.steps.runSetup('npm ci', undefined, 'main')
    expect(r.signals).toEqual([r.shutdown])
  })

  type Point = 'prepare' | 'refresh' | 'recreate' | 'tests'
  const POINTS: Point[] = ['prepare', 'refresh', 'recreate', 'tests']
  const runPoint = (r: ReturnType<typeof rig>, point: Point) => {
    if (point === 'refresh') return r.steps.refreshBase('plan', '/repo', 'main', 'npm ci')
    if (point === 'recreate')
      return r.steps.recreate({
        caller: 'delivery_resume',
        repo: '/repo',
        branch: null,
        add: async () => undefined,
        setup: { command: 'npm ci', after: async () => undefined, base: 'main' },
      })
    // `prepare` and the tests stage both call runSetup with the base.
    return r.steps.runSetup('npm ci', undefined, 'main')
  }

  it.each(POINTS)('AC1: %s writes the merge-base when setup succeeds', async (point) => {
    const r = rig()
    await runPoint(r, point)
    expect(readFileSync(setupFile(r.runDir), 'utf8')).toBe(MERGE_BASE)
  })

  it.each(POINTS)('AC1: %s leaves the file as it was when setup fails', async (point) => {
    const r = rig({ setupExit: 1 })
    writeFileSync(setupFile(r.runDir), 'old')
    await expect(runPoint(r, point)).rejects.toBeInstanceOf(Release)
    expect(readFileSync(setupFile(r.runDir), 'utf8')).toBe('old')
  })

  it('writes nothing when the project has no setup command', async () => {
    const r = rig()
    await r.steps.runSetup(null, undefined, 'main')
    expect(existsSync(setupFile(r.runDir))).toBe(false)
  })

  it.each<[string, string | null, string | null, boolean]>([
    ['equal to the merge-base', 'npm ci', MERGE_BASE, false],
    ['different from it', 'npm ci', 'other', true],
    ['missing', 'npm ci', null, true],
    ['missing, without a setup command', null, null, false],
  ])('R1: setup owed when the file is %s', async (_name, command, file, owed) => {
    const r = rig()
    if (file !== null) writeFileSync(setupFile(r.runDir), file)
    expect(await r.steps.setupOwed(command, 'main')).toBe(owed)
  })

  const UNDO_ROWS: [string, string[], string[] | undefined, string[] | null][] = [
    ['the builder’s paths only', ['a.ts', 'lock.json'], ['lock.json'], ['a.ts']],
    ['paths sorted', ['b.ts', 'a.ts'], [], ['a.ts', 'b.ts']],
    ['only the runner’s paths: no event', ['lock.json'], ['lock.json'], null],
    ['nothing uncommitted: no event', [], undefined, null],
  ]
  it.each(
    (['all', 'builders'] as const).flatMap((scope) =>
      UNDO_ROWS.map(([name, uncommitted, excluded, named]) => ({
        scope,
        name,
        uncommitted,
        excluded,
        named,
      })),
    ),
  )('AC7: undoing $scope, undo_uncommitted names $name', async (row) => {
    const { scope, uncommitted, excluded, named } = row
    const r = rig({ uncommitted, ...(excluded === undefined ? {} : { excluded }) })
    await r.steps.undoUncommitted('main', scope)
    // Every path goes in one git call; the builder's alone go only when there are any.
    expect(r.undone).toEqual(scope === 'all' ? [undefined] : named === null ? [] : [named])
    const sent = r.events.filter((e) => e.tool === 'undo_uncommitted')
    expect(readUndone(r.runDir)).toEqual(named ?? [])
    if (named === null) expect(sent).toEqual([])
    else {
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        target: `undid ${named.length} paths the build left uncommitted`,
        status: 'ok',
        agent: 'runner',
        payload: { paths: named },
      })
    }
  })
})

// A Build session the context ceiling ended is followed by a new one in the same phase row.
describe('phaseStep and the context ceiling', () => {
  const START_RUN = START as Extract<Work, { kind: 'start' }>
  const WITH_BUDGET: Extract<Work, { kind: 'start' }> = {
    kind: 'start',
    run: { ...HARNESS_RUN, task: { ...HARNESS_RUN.task, budget_usd: 7 } },
  }
  const API_ERROR = {
    kind: 'api_error',
    message: 'overloaded',
    api_status: 529,
    window: null,
    resets_at: null,
  } as const

  it('AC11: starts one rollover per ceiling result, with the first session’s budget', async () => {
    const h = harness({ acts: { 'build-1': ['ceiling', 'ceiling', 'ok'] } })
    expect(await carryOut(WITH_BUDGET, h.deps)).toBe('review')
    expect(h.rollovers).toHaveLength(2)
    expect(h.rollovers.map((r) => r.budgetUsd)).toEqual([7, 7])
    expect(h.budgets).toEqual([7])
    expect(h.rollovers.every((r) => r.contextCeiling === 150_000)).toBe(true)
    // One phase row: the same phase id, a new session each time.
    const [first, second] = h.rollovers
    expect(first?.record.phaseId).toBe(second?.record.phaseId)
    expect(first?.record.sessionId).not.toBe(second?.record.sessionId)
    expect(h.calls.filter((c) => c.startsWith('end build-1'))).toEqual(['end build-1 ok'])
  })

  it('AC11: a session a refusal retry started rolls over after the retry’s wait', async () => {
    const h = harness({
      acts: { 'build-1': ['ok', 'ceiling', 'ok'] },
      refusals: { 'build-1': [API_ERROR, null, null] },
    })
    expect(await carryOut(WITH_BUDGET, h.deps)).toBe('review')
    expect(h.sleeps).toEqual([60_000])
    expect(h.rollovers).toHaveLength(1)
    expect(h.rollovers[0]?.budgetUsd).toBe(7)
    const order = h.calls
      .filter((c) => /^(start|resume|rollover) build/.test(c))
      .map((c) => c.split(':')[0])
    expect(order).toEqual(['start build-1', 'resume build-1', 'rollover build-1'])
  })

  it('a rolled-over session that is refused is retried in place', async () => {
    const h = harness({
      acts: { 'build-1': ['ceiling', 'ok', 'ok'] },
      refusals: { 'build-1': [null, API_ERROR, null] },
    })
    expect(await carryOut(START_RUN, h.deps)).toBe('review')
    expect(h.sleeps).toEqual([60_000])
    expect(h.rollovers).toHaveLength(1)
  })

  const LEAVES = [
    ['a cancel', 'cancel', 'cancelled'],
    ['the daemon stopping', 'shutdown', 'released'],
    ['a pause', 'pause', 'released'],
  ] as const
  it.each(LEAVES)(
    'AC9: %s asked before the next session leaves without one',
    async (_n, after, outcome) => {
      const h = harness({ acts: { 'build-1': ['ceiling'] }, afterCeiling: after })
      expect(await carryOut(START_RUN, h.deps)).toBe(outcome)
      expect(h.rollovers).toEqual([])
      expect(h.of('tool_call').filter((e) => e.tool === 'context_ceiling')).toEqual([])
      if (after === 'shutdown')
        expect(h.of('error').at(-1)).toMatchObject({
          payload: { blocks: true, cause: 'runner_stopped' },
        })
      if (after === 'pause') expect(h.of('error')).toEqual([])
      expect(h.runEnd()?.payload).toMatchObject(
        outcome === 'cancelled' ? { outcome: 'cancelled' } : {},
      )
      if (outcome === 'released') expect(h.runEnd()).toBeUndefined()
    },
  )

  const RECORD = (over: Record<string, unknown> = {}) => ({
    phaseId: 'ph',
    sessionId: 's-1',
    endedSessionId: 's-0',
    head: 'old',
    context: 170_000,
    lastText: 'last words',
    ...over,
  })
  const GONE: [string, Record<string, unknown> | null, string][] = [
    ['a record naming the session', RECORD(), 'review'],
    ['no record', null, 'failed'],
    ['a record naming another session', RECORD({ sessionId: 's-other' }), 'failed'],
    ['a record naming another phase', RECORD({ phaseId: 'other' }), 'failed'],
  ]
  it.each(GONE)('AC15: a gone session with %s', async (_name, record, outcome) => {
    const h = withPlan(harness({ acts: { 'build-1': ['gone'] }, hasMessages: true }))
    const runDir = join(h.home, 'runs', HARNESS_RUN.id)
    mkdirSync(runDir, { recursive: true })
    if (record !== null) writeFileSync(join(runDir, 'rollover.json'), JSON.stringify(record))
    const work = resume(checkpoint('build', 1, 'ph'), INTERRUPTED_TEXT) as Extract<
      Work,
      { kind: 'resume' }
    >
    expect(await carryOut(work, h.deps)).toBe(outcome)
    if (outcome === 'review') {
      expect(h.rollovers).toHaveLength(1)
      expect(h.rollovers[0]?.prompt).toContain('last words')
      expect(h.of('tool_call').filter((e) => e.tool === 'context_ceiling')).toHaveLength(1)
    } else {
      expect(h.rollovers).toEqual([])
      expect(h.runEnd()?.payload).toMatchObject({
        reason: expect.stringContaining('session is gone'),
      })
    }
  })
})

describe('a process of an untested Claude Code version in a rephrase run', () => {
  it('AC11: ends the run failed, with the output in its reason, and blocks nothing', async () => {
    const failure = new StartFailure(VERSION_CHECK_COMMAND, untestedVersionOutput('2.2.0'))
    const h = harness({ startThrows: failure })
    const work: Extract<Work, { kind: 'start' }> = {
      kind: 'start',
      run: { ...HARNESS_RUN, kind: 'rephrase', spec_version: null, spec: null, base_md: 'x' },
    }
    expect(await rephraseDescription(work, h.deps)).toBe('failed')
    expect(h.runEnd()?.payload).toMatchObject({ outcome: 'failed' })
    const reason = String(h.runEnd()?.payload.reason)
    for (const text of ['2.2.0', '2.1', 'Settings']) expect(reason).toContain(text)
    for (const text of ['CLAUDE_ALLOW_UNTESTED', 'restart']) expect(reason).not.toContain(text)
    expect(h.of('error').some((e) => e.payload.blocks === true)).toBe(false)
  })
})
