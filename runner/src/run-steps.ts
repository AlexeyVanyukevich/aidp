import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BoardApi } from './api.js'
import type { Checkpoint, PhaseName as AnyPhaseName, RunnerEvent, Stage, Work } from './contract.js'

/** The phases a run itself carries: a help runs beside it. */
type PhaseName = Exclude<AnyPhaseName, 'help'>
import type { WorkConfig } from './config.js'
import { commandTimeoutMs } from './settings.js'
import { GitError, type Git } from './git.js'
import { IsolationError } from './container/engine.js'
import type { RunContainer } from './container/run-container.js'
import { rolloverNote } from './context-ceiling.js'
import { prepareLinked, removeLinked, restoreLinked } from './linked.js'
import { CODE_CHECK_COMMAND, CODE_CHECK_OUTPUT, StartFailure } from './phases/process.js'
import type { SignIn } from './claude-env.js'
import type { PhaseDeps, PhaseInput, PhaseRecord, StepResult } from './phases/phase.js'
import {
  PAUSED_MARKER,
  clearRollover,
  readBase,
  readRollover,
  writeRollover,
  addUndone,
  changedExcluded,
  growIgnored,
  readExcluded,
  readIgnored,
  writeIgnored,
  readMark,
  readPendingAnswer,
  writeBase,
  writeExcluded,
  writeMark,
  writePendingAnswer,
  type BasePhase,
} from './phases/run-dir.js'
import type { Refusal } from './refusal.js'
import { refusedReason } from './failure-reason.js'
import { ApiError } from './api.js'
import { boardRefusal, type EndFailure, type Failure, type FailureInput } from './failure.js'
import { EventSink, newEvent } from './sink.js'
import { commandFacts, runTestCommand, type CommandFacts, type TestRun } from './test-command.js'
import {
  deleteDirectory,
  guardPath,
  recordLine,
  removeCheckout,
  tail,
  type LogContext,
  type LogLine,
  type RemovalCaller,
} from './worktree-log.js'

export type Io = Pick<PhaseInput, 'worktree' | 'runDir' | 'budgetUsd'>
type PhaseOf = PhaseRecord['phase']

/** The phase calls a run makes, injected so the stages are testable without a process. */
export interface Phases {
  start(
    input: PhaseInput,
    deps: PhaseDeps,
    ids: { phaseId: string; sessionId: string },
    baseCommits?: readonly string[],
  ): Promise<StepResult>
  resume(
    record: PhaseRecord,
    message: string,
    io: Io,
    deps: PhaseDeps,
    baseCommits?: readonly string[],
  ): Promise<StepResult>
  restart(
    record: PhaseRecord,
    handoff: string,
    io: Io,
    deps: PhaseDeps,
    baseCommits?: readonly string[],
  ): Promise<StepResult>
  /** A new session of the same phase row, after one ended at the context ceiling. */
  rollover(
    record: PhaseRecord,
    prompt: string,
    io: Io,
    deps: PhaseDeps,
    baseCommits?: readonly string[],
  ): Promise<StepResult>
  end(record: PhaseRecord, ok: boolean, deps: PhaseDeps): Promise<void>
}

/** What carrying out any run needs. */
export interface RunDeps {
  api: BoardApi
  git: Git
  sink: EventSink
  setToken(token: string): void
  phases: Phases
  /** Runs a project command; the real one when absent. */
  runTests?: typeof runTestCommand
  /** An isolated run's container, where its processes and commands run. */
  box?: RunContainer
  /** Settles how each Claude Code process of the run signs in. */
  signIn?: SignIn
  config: WorkConfig
  /** The runner's code fingerprint at its start, and the source of its current one. */
  runnerCode: string
  currentCode?: () => string
  /** The owner cancelled the run. */
  signal: AbortSignal
  /** The daemon is stopping: the run is blocked, to be resumed (slice 2 spec, §8). */
  shutdown?: AbortSignal
  /** The board refused the runner's key: nothing more is written, and the worktree stays. */
  refused?: AbortSignal
  /** Asks the board now whether it still takes the runner's key. */
  keyRefused?: () => Promise<boolean>
  /** The heartbeat said the run paused. */
  pauseRequested?: () => boolean
  /** The removal log's clock. */
  clock?: () => Date
  /** Waits before a retry; resolves early when `signal` aborts. A real timer when absent. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * A sink for work the board may take away: its run token is refused from that moment, so the events
 * of work that is `gone` are dropped. A `run_end` is not: its refusal keeps the worktree.
 */
export class TakenAwaySink extends EventSink {
  constructor(
    api: BoardApi,
    file: string,
    token: () => string,
    private readonly gone: () => Promise<boolean>,
  ) {
    super(api, file, token)
  }

  override async send(events: RunnerEvent[]): Promise<void> {
    try {
      await super.send(events)
    } catch (error) {
      const refused = error instanceof ApiError && error.status === 401
      if (!refused || events.some((e) => e.type === 'run_end') || !(await this.gone())) throw error
    }
  }
}

/** The waits before the three in-place retries of a refused process (R3). */
export const RETRY_WAITS_MS = [60_000, 300_000, 900_000] as const
const IN_PLACE_KINDS: readonly string[] = ['api_error', 'no_result']

const realSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

/** `released`: paused or blocked — the worktree kept, no `run_end`, the run resumable. */
export type Outcome = 'review' | 'failed' | 'cancelled' | 'released'

export const INTERRUPTED = 'You were interrupted. Continue from where you stopped.'
const NOTE_PATHS = 100

const BASE_MOVED_LAST: Record<BasePhase, string> = {
  plan: 'Check your plan against these changes, and save a revised plan with save_plan if the plan changes.',
  spec: 'Check your questions and your draft against these changes, and save the spec again with save_spec if it changes.',
}

/** What the planner or spec-writer is told when the base moved since it last read the code. */
export function baseMovedNote(
  phase: BasePhase,
  change: {
    from: string
    to: string
    commits: number
    paths: string[]
  },
): string {
  const listed = change.paths.slice(0, NOTE_PATHS)
  const more = change.paths.length - listed.length
  return [
    `The base branch moved while the run was paused. You last read the code at ${change.from}; it is now at ${change.to}, ${change.commits} ${change.commits === 1 ? 'commit' : 'commits'} later.`,
    'Paths changed between them:',
    ...listed,
    ...(more > 0 ? [`and ${more} more`] : []),
    BASE_MOVED_LAST[phase],
  ].join('\n')
}

const SAVED_WORDS = "delivered the owner's answer kept from before the block"
const SAVED_APPROVAL = 'went on to Build on the Approve plan kept from before the block'

/** The cause of every `End` for a cancel the runner carries out. */
const CANCELLED: EndFailure = { cause: 'cancelled' }

const SESSION_GONE = "the run's Claude Code session is gone; Re-run starts again from Plan"

/** Ends the run: caught once, at the bottom. */
export class End extends Error {
  constructor(
    readonly outcome: 'failed' | 'cancelled',
    readonly reason: string | null,
    /** Names the cause; an `End` without one is `other`, or `cancelled` for a cancel. */
    readonly failure?: EndFailure,
  ) {
    super(reason ?? outcome)
  }
}
/** Stops carrying the run out without ending it: it paused, or it is blocked. */
export class Release extends Error {}

export interface State {
  stage: Stage
  attempt: number
  phase: PhaseRecord | null
  planId: string | null
  failingId: string | null
  /** The answer or nudge for the phase a resume continues; null once used, or for a plan approved. */
  message: string | null
}

const PHASE_STAGES: readonly Stage[] = ['spec', 'plan', 'build', 'verify']
const isPhase = (stage: Stage): stage is PhaseOf & Stage => PHASE_STAGES.includes(stage)

/** Where a run stands: from the start, or from a checkpoint with the answer or a nudge. */
export function stateOf(work: Extract<Work, { kind: 'start' | 'resume' }>): State {
  if (work.kind === 'start')
    return {
      stage: 'prepare',
      attempt: 1,
      phase: null,
      planId: null,
      failingId: null,
      message: null,
    }
  const { checkpoint } = work
  const { stage, session, phase_id: phaseId } = checkpoint
  return {
    stage,
    attempt: checkpoint.attempt,
    phase:
      !isPhase(stage) || session === null || phaseId === null
        ? null
        : {
            runId: work.run.id,
            phaseId,
            phase: stage,
            attempt: checkpoint.attempt,
            sessionId: session.id,
            baseline: session.baseline,
            reported: session.reported,
            interrupted: session.interrupted === true,
            summary: '',
          },
    planId: checkpoint.plan_artifact_id,
    failingId: checkpoint.failing_report_id,
    message: work.message,
  }
}

/**
 * The machinery every run's stages share (slice 2 spec, §6): a checkpoint as each stage begins
 * and after each process, a block where the run stands, one process of a phase, and its end.
 */
export function runSteps(work: Extract<Work, { kind: 'start' | 'resume' }>, deps: RunDeps, io: Io) {
  const { run } = work
  const state = stateOf(work)
  const phaseDeps: PhaseDeps = {
    api: deps.api,
    sink: deps.sink,
    claudeBin: deps.config.claudeBin,
    boardUrl: deps.config.boardUrl,
    allowUntested: deps.config.allowUntested,
    runnerCode: deps.runnerCode,
    ...(deps.currentCode === undefined ? {} : { currentCode: deps.currentCode }),
    signal: deps.signal,
    ...(deps.shutdown === undefined ? {} : { shutdown: deps.shutdown }),
    ...(deps.pauseRequested === undefined ? {} : { pauseRequested: deps.pauseRequested }),
    contextCeiling: deps.config.contextCeilingTokens,
    ...(deps.box === undefined ? {} : { box: deps.box }),
    project: work.run.project?.key ?? null,
    ...(deps.signIn === undefined ? {} : { signIn: deps.signIn }),
    timing: {
      pauseGraceMs: deps.config.pauseGraceMs,
      stopGraceMs: deps.config.stopGraceMs,
      markerPollMs: deps.config.markerPollMs,
    },
  }

  const linkedDir = runPaths(deps.config.home, run.id).linked

  /** The ids of this run's phases by name and attempt: a failure points at one of its own. */
  const known = new Map<string, string>()
  const remember = (record: PhaseRecord | null) => {
    if (record !== null) known.set(`${record.phase}:${record.attempt}`, record.phaseId)
  }
  remember(state.phase)

  /** The record of a failure, with the stage and the id of the phase it points at. */
  const failureOf = (input: FailureInput): Failure => {
    const phase = input.phase ?? null
    const attempt = input.attempt ?? null
    return {
      cause: input.cause,
      stage: input.stage === undefined ? state.stage : input.stage,
      phase,
      attempt,
      phase_id:
        phase === null || attempt === null ? null : (known.get(`${phase}:${attempt}`) ?? null),
      reason: input.reason,
      detail: input.detail ?? null,
    }
  }

  const send = (type: 'checkpoint' | 'error' | 'tool_call', fields: object) =>
    deps.sink.send([newEvent({ runId: run.id, phaseId: null, type }, fields)])

  /** A tool_call the runner itself made, as the board shows it. */
  const runnerEvent = (fields: object) =>
    deps.sink.send([
      newEvent({ runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' }, fields),
    ])

  /** Every removal the run makes is logged, and the board is told where a token allows. */
  const removals: LogContext = {
    home: deps.config.home,
    runId: run.id,
    clock: deps.clock ?? (() => new Date()),
    notify: (line: LogLine) =>
      deps.sink.send([
        newEvent(
          { runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' },
          {
            tool: 'remove_worktree',
            target: line.path,
            status: line.result === 'removed' || line.result === 'deleted' ? 'ok' : 'error',
            payload: {
              action: line.action,
              caller: line.caller,
              result: line.result,
              run_id: line.run_id,
              ...(line.resolved === undefined ? {} : { resolved: line.resolved }),
              ...(line.output === undefined ? {} : { output: line.output }),
            },
          },
        ),
      ]),
  }
  const removeWorktree = (caller: RemovalCaller, repo: string, path: string) =>
    removeCheckout(removals, deps.git, repo, caller, path)

  /**
   * A title or rephrase run is never paused, blocked or resumed: it keeps no checkpoint, and
   * fails instead.
   */
  const endsFailed = run.kind === 'title' || run.kind === 'rephrase'
  const STOPPED = 'the runner stopped'

  const checkpoint = async () => {
    if (endsFailed) return
    let head: string | null = null
    if (existsSync(io.worktree)) head = await deps.git.head(io.worktree).catch(() => null)
    const payload: Checkpoint = {
      stage: state.stage,
      attempt: state.attempt,
      phase_id: state.phase?.phaseId ?? null,
      session:
        state.phase === null
          ? null
          : {
              id: state.phase.sessionId,
              baseline: state.phase.baseline,
              reported: state.phase.reported,
              ...(state.phase.interrupted ? { interrupted: true } : {}),
            },
      head,
      plan_artifact_id: state.planId,
      failing_report_id: state.failingId,
    }
    await send('checkpoint', { payload })
  }

  /** A failure that does not end the run: a round that goes on, or a block. */
  const runFailure = async (input: FailureInput): Promise<void> => {
    const failure = failureOf(input)
    await deps.sink.send([
      newEvent(
        { runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' },
        { tool: 'run_failure', target: failure.cause, status: 'error', payload: { ...failure } },
      ),
    ])
  }

  const block = async (
    cause: 'step_failed' | 'runner_stopped' | 'cannot_run',
    detail: {
      command?: string
      output?: string
      missing?: 'prerequisite' | 'command'
      message?: string
    } & Partial<CommandFacts> = {},
  ): Promise<never> => {
    await checkpoint()
    await send('error', { payload: { blocks: true, cause, stage: state.stage, ...detail } })
    throw new Release()
  }

  /**
   * Blocks the run because something outside it refused a process: the checkpoint names the
   * phase and its session, and Resume continues that session.
   */
  const blockRefused = async (
    refusal: Refusal,
    stage: Stage = state.stage,
    /** Set when the refusal was read from a command's output. */
    sleptMs?: number,
  ): Promise<never> => {
    await checkpoint()
    await send('error', {
      payload: {
        blocks: true,
        cause: 'refused',
        stage,
        refusal: refusal.kind,
        ...(refusal.account === undefined ? {} : { account: refusal.account }),
        message: refusal.message,
        api_status: refusal.api_status,
        window: refusal.window,
        resets_at: refusal.resets_at,
        ...(sleptMs === undefined ? {} : { slept_ms: sleptMs }),
      },
    })
    throw new Release()
  }

  /** Runs the setup command and sends its event; what a failure means is the caller's. */
  const execSetup = async (command: string): Promise<TestRun> => {
    // What setup writes under gitignored paths is the runner's doing, so it joins the record.
    const recorded = readIgnored(io.runDir) !== null
    const before = recorded ? await deps.git.ignoredPaths(io.worktree) : []
    const result = await (deps.runTests ?? runTestCommand)(command, io.worktree, {
      timeoutMs: commandTimeoutMs(work.run.project),
      ...(deps.shutdown === undefined ? {} : { signal: deps.shutdown }),
      ...(deps.box === undefined ? {} : { box: deps.box }),
    })
    if (recorded) growIgnored(io.runDir, newPaths(before, await deps.git.ignoredPaths(io.worktree)))
    // A command the daemon's stop ended, or that ended while it stopped, is never judged: the
    // run is blocked `runner_stopped`, with no setup event and no `step_failed` (AIDP-265).
    await stopIfShuttingDown()
    const ok = result.exitCode === 0
    await send('tool_call', {
      tool: 'setup_command',
      target: command,
      status: ok ? 'ok' : 'error',
      duration_ms: result.durationMs,
      payload: {
        exit_code: result.exitCode,
        timed_out: result.timedOut,
        truncated: result.truncated,
        slept_ms: result.sleptMs,
        output_tail: result.output.slice(-4_096),
      },
    })
    return result
  }

  /**
   * The project's setup command, run in the fresh worktree before any phase starts, so the
   * repository's own rules (its dependencies) are there when the agents' sessions begin. A
   * failure or a timeout blocks the run in `prepare`; Resume runs the stage again.
   */
  const runSetup = async (
    command: string | null,
    beforeBlock?: () => Promise<void>,
    base?: string,
  ) => {
    if (command === null) return
    const result = await execSetup(command)
    if (result.exitCode !== 0) {
      await beforeBlock?.()
      await block('step_failed', {
        command,
        output: result.output.slice(-4_096),
        ...commandFacts(result, commandTimeoutMs(work.run.project)),
      })
    }
    deps.box?.setupDone()
    // The commit setup ran on, so a later rebase of the branch is known to make setup owed.
    if (base !== undefined)
      writeMark(io.runDir, 'setup', await deps.git.mergeBase(io.worktree, base))
  }

  /**
   * A resumed isolated run whose container was made again has nothing setup installed in the old
   * one: setup runs again before any process (R24). `after` records what it wrote.
   */
  const setupInContainer = async (
    command: string | null,
    base: string,
    after: () => Promise<void>,
  ): Promise<void> => {
    if (deps.box === undefined || command === null) return
    await deps.box.ensure()
    if (!deps.box.setupOwed()) return
    await runSetup(command, after, base)
    await after()
  }

  /**
   * Whether setup is owed: the project has a setup command, and the merge-base of HEAD and
   * `origin/<base>` is not the one setup last ran on (or setup never recorded one).
   */
  const setupOwed = async (command: string | null, base: string): Promise<boolean> =>
    command !== null &&
    readMark(io.runDir, 'setup') !== (await deps.git.mergeBase(io.worktree, base))

  /**
   * What the runner undoes before the test command, and at the end of Verify: the uncommitted
   * paths the builder (or verifier) left, those not in `excluded-paths.json` or whose content is
   * no longer what the runner wrote there; and, when `ignored-paths.json` exists, the ignored
   * paths it does not hold. Both lists are sorted.
   */
  const strayPaths = async (
    base: string,
    withIgnored: boolean,
  ): Promise<{ paths: string[]; ignored: string[] }> => {
    const excluded = new Set(readExcluded(io.runDir))
    const changed = new Set(withIgnored ? changedExcluded(io.runDir, io.worktree) : [])
    const { uncommitted } = await deps.git.changedPaths(io.worktree, base)
    const paths = uncommitted.filter((p) => !excluded.has(p) || changed.has(p)).sort()
    const known = withIgnored ? readIgnored(io.runDir) : null
    const ignored =
      known === null
        ? []
        : (await deps.git.ignoredPaths(io.worktree)).filter((p) => !known.includes(p)).sort()
    return { paths, ignored }
  }

  /**
   * Undoes the uncommitted paths of the tests stage: every one, or with `builders` only the
   * builder's, keeping the runner's own, and removing the new ignored paths. The builder's are
   * recorded in `undone-paths.json` and named in an event.
   */
  const undoUncommitted = async (
    base: string,
    scope: 'all' | 'builders' = 'all',
  ): Promise<void> => {
    const { paths, ignored } = await strayPaths(base, scope === 'builders')
    if (scope === 'all') await deps.git.undoUncommitted(io.worktree, base)
    else if (paths.length > 0) await deps.git.undoUncommitted(io.worktree, base, paths)
    if (ignored.length > 0) await deps.git.removeIgnored(io.worktree, ignored)
    const undone = [...paths, ...ignored].sort()
    if (undone.length > 0) addUndone(io.runDir, undone)
    if (undone.length > 0)
      await runnerEvent({
        tool: 'undo_uncommitted',
        target: `undid ${undone.length} paths the build left uncommitted`,
        status: 'ok',
        payload: { paths: undone },
      })
  }

  /**
   * What the verifier left in the worktree is undone when its phase ends, selected as before the
   * test command. It is not recorded in `undone-paths.json`: the build did not leave it.
   */
  const undoVerifierFiles = async (base: string): Promise<void> => {
    const { paths, ignored } = await strayPaths(base, true)
    if (paths.length > 0) await deps.git.undoUncommitted(io.worktree, base, paths)
    if (ignored.length > 0) await deps.git.removeIgnored(io.worktree, ignored)
    const undone = [...paths, ...ignored].sort()
    if (undone.length > 0)
      await runnerEvent({
        tool: 'undo_verifier_files',
        target: `undid ${undone.length} paths the verifier left`,
        status: 'ok',
        payload: { paths: undone },
      })
  }

  /**
   * A resumed run whose worktree directory is gone gets it made again: `add` makes the worktree
   * (and may fail with a `GitError`, which blocks the run), `setup` then runs the project's setup
   * command. Whatever a failed attempt left at the path is cleared first, so Resume can try
   * again. Every attempt is logged and sent to the board.
   */
  const recreate = async (o: {
    caller: 'delivery_resume' | 'draft_resume'
    repo: string
    branch: string | null
    add: () => Promise<void>
    setup?: { command: string | null; after: () => Promise<void>; base?: string }
  }): Promise<void> => {
    const report = async (
      result: 'recreated' | 'failed',
      fields: { head?: string; output?: string },
    ) => {
      const guard = guardPath(removals.home, run.id, io.worktree)
      recordLine(removals, {
        action: 'recreate',
        caller: o.caller,
        path: io.worktree,
        ...(guard.resolved === undefined ? {} : { resolved: guard.resolved }),
        result,
        ...(fields.output === undefined ? {} : { output: fields.output }),
      })
      await deps.sink.send([
        newEvent(
          { runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' },
          {
            tool: 'recreate_worktree',
            target: io.worktree,
            status: result === 'recreated' ? 'ok' : 'error',
            payload: {
              caller: o.caller,
              result,
              ...(o.branch === null ? {} : { branch: o.branch }),
              ...(fields.head === undefined ? {} : { head: fields.head }),
              ...(fields.output === undefined ? {} : { output: tail(fields.output) }),
            },
          },
        ),
      ])
    }
    const clear = async () => {
      await removeCheckout(removals, deps.git, o.repo, 'recreate', io.worktree)
      if (existsSync(io.worktree)) await deleteDirectory(removals, 'recreate', io.worktree)
    }
    if (o.branch !== null && !(await deps.git.branchExists(o.repo, o.branch))) {
      const reason = `the run's worktree and its branch ${o.branch} are gone`
      await report('failed', { output: reason })
      throw new End('failed', reason, { cause: 'worktree_gone', detail: { branch: o.branch } })
    }
    try {
      await o.add()
    } catch (error) {
      await clear()
      await report('failed', {
        output: error instanceof GitError ? error.output : String(error),
      })
      throw error
    }
    const head = await deps.git.head(io.worktree).catch(() => undefined)
    await report('recreated', head === undefined ? {} : { head })
    // A worktree made afresh holds no ignored path of the builder's: what it holds starts the record.
    writeIgnored(io.runDir, await deps.git.ignoredPaths(io.worktree))
    if (o.setup !== undefined) {
      await runSetup(o.setup.command, clear, o.setup.base)
      await o.setup.after()
    }
  }

  /**
   * A checkout of each project this one links to, made once, in `prepare`: the run's links are
   * fixed there. A failed fetch or worktree is a `GitError`, which blocks the run.
   */
  const prepareLinkedCheckouts = () =>
    prepareLinked(deps.git, run.links ?? [], linkedDir, io.runDir, removals)

  /** A resume past `prepare`: checkouts deleted while the run was paused are made again. */
  const restoreLinkedCheckouts = () => restoreLinked(deps.git, io.runDir)

  /**
   * A Plan-stage resume's refresh: the worktree and the linked checkouts move to the current
   * base, the runner's own uncommitted changes are undone first, and setup runs again. Returns
   * the note for a planner whose last read is not the new HEAD, or null.
   */
  const refreshBase = async (
    phase: BasePhase,
    repo: string,
    base: string,
    setupCommand: string | null,
  ): Promise<string | null> => {
    await deps.git.fetchBase(repo, base)
    if (readBase(io.runDir, phase) === null)
      writeBase(io.runDir, phase, await deps.git.head(io.worktree))
    await deps.git.undoUncommitted(io.worktree, base)
    await deps.git.fastForward(io.worktree, base)
    await prepareLinkedCheckouts()
    await runSetup(setupCommand, undefined, base)
    writeExcluded(
      io.runDir,
      setupCommand === null ? [] : (await deps.git.changedPaths(io.worktree, base)).uncommitted,
      io.worktree,
    )
    const from = readBase(io.runDir, phase)
    const to = await deps.git.head(io.worktree)
    if (from === null || from === to) return null
    return baseMovedNote(phase, {
      from,
      to,
      commits: await deps.git.commitCount(io.worktree, from, to),
      paths: await deps.git.changedBetween(io.worktree, from, to),
    })
  }

  /** Tells the board a saved answer was delivered after the refresh. */
  const savedAnswerSent = (approval: boolean) =>
    deps.sink.send([
      newEvent(
        { runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' },
        {
          tool: 'saved_answer',
          target: approval ? SAVED_APPROVAL : SAVED_WORDS,
          status: 'ok',
        },
      ),
    ])

  /**
   * A spec-stage resume's answer: kept before the refresh, which may block, and put back in
   * place of a nudge. `answered`: the process gets an answer, to clear once it returns;
   * `replaced`: that answer is the one kept from an earlier resume.
   */
  const keepWords = (): { answered: boolean; replaced: boolean } => {
    const saved = readPendingAnswer(io.runDir)
    const nudge = state.message === INTERRUPTED
    const replaced = nudge && saved?.kind === 'words'
    if (replaced) state.message = saved.text
    else if (state.message !== null && !nudge)
      writePendingAnswer(io.runDir, { kind: 'words', text: state.message })
    return { answered: replaced || (state.message !== null && !nudge), replaced }
  }

  /** The daemon is stopping: between steps, the run is blocked where it stands. */
  const stopIfShuttingDown = async () => {
    if (deps.shutdown?.aborted === true) {
      if (endsFailed) throw new End('failed', STOPPED)
      await block('runner_stopped')
    }
  }

  /**
   * One process of the current stage's phase: starting it, continuing its session, or — when
   * that session is gone with nothing in it — starting it again. Returns once the process ended
   * by itself; a pause, a cancel or a stop leaves through `Release` or `End`.
   */
  const phaseStep = async (
    name: PhaseOf,
    handoff: () => Promise<string>,
    options: {
      note?: string | null
      delivered?: () => void
      baseBranch?: string
      /** A note a resumed process is told first; read after the phase is known to resume. */
      resumeNote?: () => Promise<string | null>
      /** Called as each process of the phase is about to begin. */
      processBegins?: () => Promise<void>
    } = {},
  ): Promise<StepResult> => {
    let result: StepResult
    /** Keeps what a process came to, then leaves for a pause, a cancel, a stop or moved code. */
    const settle = async (done: StepResult): Promise<StepResult> => {
      state.phase = done.record
      remember(done.record)
      await checkpoint()
      if (done.stopped === 'cancelled')
        throw new End('cancelled', 'cancelled by the owner', CANCELLED)
      if (done.stopped === 'shutdown') {
        if (endsFailed) throw new End('failed', STOPPED)
        await block('runner_stopped')
      }
      if (done.stopped === 'paused' && !endsFailed) throw new Release()
      if (done.codeMoved === true) throw new StartFailure(CODE_CHECK_COMMAND, CODE_CHECK_OUTPUT)
      return done
    }
    /**
     * A Build's base commits, recorded on its `phase_start`: the merge-base of HEAD with the base,
     * then the base's own commit when it differs. A `GitError` blocks the run before the phase call.
     */
    const baseCommits = async (): Promise<string[] | undefined> => {
      if (name !== 'build' || options.baseBranch === undefined) return undefined
      const mergeBase = await deps.git.mergeBase(io.worktree, options.baseBranch)
      const origin = await deps.git.revParse(io.worktree, `origin/${options.baseBranch}`)
      return mergeBase === origin ? [mergeBase] : [mergeBase, origin]
    }
    // The planner's last read of the code, recorded before the process reads it again.
    const recordRead = async () => {
      if (name === 'plan' || name === 'spec')
        writeBase(io.runDir, name, await deps.git.head(io.worktree))
    }
    /** A cancel, a stop or a pause asked since the process ended leaves before a session starts. */
    const leaveIfStopped = async () => {
      if (deps.signal.aborted) throw new End('cancelled', 'cancelled by the owner', CANCELLED)
      if (deps.shutdown?.aborted === true) {
        if (endsFailed) throw new End('failed', STOPPED)
        await block('runner_stopped')
      }
      if (
        !endsFailed &&
        (deps.pauseRequested?.() === true || existsSync(join(io.runDir, PAUSED_MARKER)))
      )
        throw new Release()
    }
    /**
     * Starts a new session of the phase after the one of `from` ended at the context ceiling (or
     * was lost before it wrote a message): the Build handoff again, with the note of what the
     * commits and the tree hold now. The record of it is written before the checkpoint names the
     * new session.
     */
    const rollOver = async (
      from: PhaseRecord,
      ended: { context: number; head: string; lastText: string | null },
    ): Promise<StepResult> => {
      await leaveIfStopped()
      let commits: { sha: string; subject: string }[] = []
      let uncommitted: string[] = []
      if (options.baseBranch !== undefined) {
        const changed = await deps.git.changedPaths(io.worktree, options.baseBranch)
        commits = (await deps.git.logRange(io.worktree, changed.mergeBase, 'HEAD')).reverse()
        const excluded = new Set(readExcluded(io.runDir))
        uncommitted = changed.uncommitted.filter((p) => !excluded.has(p))
      }
      const note = rolloverNote({
        commits,
        uncommitted,
        lastText: ended.lastText,
        context: ended.context,
      })
      const prompt = `${await handoff()}\n\n${note}`
      const fresh: PhaseRecord = { ...from, sessionId: randomUUID(), baseline: {} }
      writeRollover(io.runDir, {
        phaseId: fresh.phaseId,
        sessionId: fresh.sessionId,
        endedSessionId: from.sessionId,
        head: ended.head,
        context: ended.context,
        lastText: ended.lastText,
      })
      state.phase = fresh
      await checkpoint()
      await runnerEvent({
        tool: 'context_ceiling',
        target: `a new session after the context reached ${ended.context} tokens`,
        status: 'ok',
        payload: {
          context: ended.context,
          ceiling: deps.config.contextCeilingTokens,
          commit: ended.head,
          session_id: fresh.sessionId,
        },
      })
      await options.processBegins?.()
      return deps.phases.rollover(fresh, prompt, io, phaseDeps, await baseCommits())
    }
    /**
     * Continues the phase's session with `message`. A session that is gone fails the run when
     * the phase held messages, and otherwise starts the phase again in the same row.
     */
    const continueSession = async (record: PhaseRecord, message: string) => {
      await recordRead()
      await options.processBegins?.()
      const done = await deps.phases.resume(record, message, io, phaseDeps, await baseCommits())
      if (!done.sessionGone) return done
      // A rolled-over session that is gone — its process never started, or was stopped before it
      // wrote a message — is started again as a rollover, not failed.
      const rolled = readRollover(io.runDir)
      if (
        rolled !== null &&
        rolled.phaseId === record.phaseId &&
        rolled.sessionId === record.sessionId
      )
        return rollOver(record, {
          context: rolled.context,
          head: await deps.git.head(io.worktree).catch(() => rolled.head),
          lastText: rolled.lastText,
        })
      if (await deps.api.phaseHasMessages(run.id, record.phaseId))
        throw new End('failed', SESSION_GONE, {
          cause: 'phase_failed',
          phase: record.phase,
          attempt: record.attempt,
        })
      const prompt = await handoff()
      await recordRead()
      await options.processBegins?.()
      return deps.phases.restart(record, prompt, io, phaseDeps, await baseCommits())
    }
    if (state.phase === null) {
      // The ids first, so the checkpoint names the phase and session before the process starts.
      const ids = { phaseId: randomUUID(), sessionId: randomUUID() }
      state.phase = {
        runId: run.id,
        phaseId: ids.phaseId,
        phase: name,
        attempt: state.attempt,
        sessionId: ids.sessionId,
        baseline: {},
        reported: {},
        interrupted: false,
        summary: '',
      }
      remember(state.phase)
      const prompt = await handoff()
      const commits = await baseCommits()
      await checkpoint()
      await recordRead()
      await options.processBegins?.()
      result = await deps.phases.start(
        { runId: run.id, phase: name, attempt: state.attempt, handoff: prompt, ...io },
        phaseDeps,
        ids,
        commits,
      )
    } else {
      const moved = await options.resumeNote?.()
      const notes = [options.note, moved].filter((n) => n !== null && n !== undefined)
      const message = `${notes.map((n) => `${n}\n\n`).join('')}${state.message ?? INTERRUPTED}`
      result = await continueSession(state.phase, message)
      state.message = null
    }
    // Whatever the process did, it has had the answer: a pause, a cancel or a stop must not
    // leave it to be sent again.
    options.delivered?.()
    result = await settle(result)
    // A refused process: blocked, or retried in place after a wait (R2, R3).
    let retries = 0
    for (;;) {
      // A session the context ceiling ended: the next one carries on, however it began.
      if (result.stopped === 'ceiling' && result.ceiling !== undefined) {
        result = await settle(
          await rollOver(result.record, {
            context: result.ceiling.context,
            head: result.ceiling.head,
            lastText: result.ceiling.lastText,
          }),
        )
        continue
      }
      if (result.refusal === undefined) return result
      const { refusal } = result
      if (endsFailed) throw new End('failed', refusedReason(run.kind, refusal))
      if (!IN_PLACE_KINDS.includes(refusal.kind) || retries >= RETRY_WAITS_MS.length)
        return blockRefused(refusal)
      const wait = RETRY_WAITS_MS[retries] ?? 0
      retries += 1
      await runnerEvent({
        tool: 'refusal_retry',
        target: `retry ${retries} of ${RETRY_WAITS_MS.length} after ${wait / 60_000} min: ${refusal.kind}`,
        status: 'error',
        payload: {
          refusal: refusal.kind,
          message: refusal.message,
          api_status: refusal.api_status,
          window: refusal.window,
          resets_at: refusal.resets_at,
        },
      })
      const signals = [deps.signal, ...(deps.shutdown === undefined ? [] : [deps.shutdown])]
      await (deps.sleep ?? realSleep)(wait, AbortSignal.any(signals))
      if (deps.signal.aborted) throw new End('cancelled', 'cancelled by the owner', CANCELLED)
      if (deps.shutdown?.aborted === true) await block('runner_stopped')
      if (state.phase === null) throw new End('failed', 'the refused phase has no session')
      result = await settle(await continueSession(state.phase, INTERRUPTED))
    }
  }

  const endPhase = async (ok: boolean) => {
    if (state.phase !== null) await deps.phases.end(state.phase, ok, phaseDeps)
    clearRollover(io.runDir)
    state.phase = null
  }

  const failPhase = async (name: PhaseName): Promise<never> => {
    await endPhase(false)
    throw new End(
      'failed',
      state.attempt === 1 && name !== 'build'
        ? `the ${name} phase failed`
        : `the ${name} phase failed on attempt ${state.attempt}`,
      { cause: 'phase_failed', phase: name, attempt: state.attempt },
    )
  }

  /** Leaves the run as it stands when the board no longer takes the runner's key. */
  const leaveIfRefused = async () => {
    if (await deps.keyRefused?.()) throw new Release()
  }

  /** Whether the board's refusal of the key is why `error` happened, or has happened by now. */
  const takenAway = async (error?: unknown): Promise<boolean> => {
    if (error instanceof ApiError && error.status === 401) await deps.keyRefused?.()
    return deps.refused?.aborted === true
  }

  /**
   * Carries the run's stages out and settles it: a git or gh step that failed blocks the run
   * where it stands, `End` ends it, `Release` leaves it resumable. A run that ended removes its
   * worktree and reports its `run_end`.
   */
  const carry = async <Done extends string>(
    where: { repo: string; branch: string | null },
    stages: () => Promise<{ outcome: Done; extra: Record<string, unknown> }>,
  ): Promise<Done | Exclude<Outcome, 'review'>> => {
    let outcome: Done | Exclude<Outcome, 'review'> = 'failed'
    let extra: Record<string, unknown> = {}
    let failure: Failure | undefined
    try {
      deps.setToken(await deps.api.issueToken(run.id))
      const done = await stages()
      outcome = done.outcome
      extra = done.extra
    } catch (error) {
      // Whatever it came to: the board has ended the run, and the worktree stays.
      if (await takenAway(error)) return 'released'
      if (error instanceof Release && !endsFailed) {
        outcome = 'released'
      } else if (endsFailed && (error instanceof GitError || error instanceof StartFailure)) {
        // A title or rephrase run is never blocked: it fails, and the owner asks again.
        outcome = 'failed'
        extra = { reason: `the ${run.kind} run could not go on: ${error.output.slice(-500)}` }
      } else if (error instanceof GitError || error instanceof StartFailure) {
        // A git or gh step, or a Claude Code process that did not start, blocks the run where it
        // stands; Resume retries the step.
        outcome = 'released'
        await runFailure({
          cause: error instanceof GitError ? 'git_step' : 'start_failed',
          reason:
            error instanceof GitError
              ? `A git step failed: ${error.command}`
              : error instanceof IsolationError
                ? 'The run could not be isolated'
                : `Claude Code could not be started: ${error.command}`,
          detail: { command: error.command, output: error.output },
        }).catch(() => undefined)
        await block('step_failed', { command: error.command, output: error.output }).catch(
          () => undefined,
        )
      } else if (error instanceof End) {
        outcome = error.outcome
        extra = { reason: error.reason }
        failure = failureOf({
          reason:
            error.reason ??
            (error.outcome === 'cancelled' ? 'cancelled by the owner' : 'the run failed'),
          ...(error.outcome === 'cancelled'
            ? CANCELLED
            : { cause: 'other' as const, detail: { message: error.reason ?? error.message } }),
          ...error.failure,
        })
      } else if (error instanceof ApiError) {
        outcome = 'failed'
        failure = failureOf(boardRefusal(error))
        extra = { reason: failure.reason }
      } else {
        outcome = 'failed'
        const reason = error instanceof Error ? error.message : String(error)
        extra = { reason }
        failure = failureOf({ cause: 'other', reason, detail: { message: reason } })
      }
    }
    if (await takenAway()) return 'released'
    if (outcome !== 'released') {
      // The board must accept the end before anything is removed: a refused end keeps the
      // worktree, so Resume has something to continue from.
      try {
        // A title or rephrase run is never resumed: a phase a stop left open ends with the run.
        if (endsFailed) await endPhase(false)
        await deps.sink.send([
          newEvent(
            { runId: run.id, phaseId: null, type: 'run_end' },
            {
              payload: {
                outcome,
                ...(where.branch === null ? {} : { branch: where.branch }),
                worktree_path: io.worktree,
                ...extra,
                ...(failure === undefined || endsFailed ? {} : { failure }),
              },
            },
          ),
        ])
      } catch (error) {
        if (await takenAway(error)) return 'released'
        recordLine(removals, {
          action: 'keep',
          caller: 'run_end',
          path: io.worktree,
          result: 'kept',
          output: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
      // The container holds the clone's mount: it goes first.
      await deps.box?.remove()
      await removeWorktree('run_end', where.repo, io.worktree)
      await removeLinked(deps.git, linkedDir, io.runDir, removals, 'run_end').catch(() => undefined)
    }
    return outcome
  }

  return {
    state,
    checkpoint,
    block,
    blockRefused,
    execSetup,
    runSetup,
    setupOwed,
    setupInContainer,
    undoUncommitted,
    undoVerifierFiles,
    runnerEvent,
    prepareLinkedCheckouts,
    restoreLinkedCheckouts,
    refreshBase,
    savedAnswerSent,
    keepWords,
    stopIfShuttingDown,
    leaveIfRefused,
    phaseStep,
    runFailure,
    failureOf,
    endPhase,
    failPhase,
    carry,
    removeWorktree,
    recreate,
  }
}

/** The paths of `after` that `before` did not hold. */
export const newPaths = (before: string[], after: string[]): string[] => {
  const had = new Set(before)
  return after.filter((p) => !had.has(p))
}

/** The run's directories, by the runner's own convention. */
export function runPaths(
  home: string,
  runId: string,
): { worktree: string; runDir: string; linked: string } {
  return {
    worktree: join(home, 'worktrees', runId),
    runDir: join(home, 'runs', runId),
    linked: join(home, 'worktrees', `${runId}-linked`),
  }
}
