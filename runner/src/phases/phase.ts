import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BoardApi } from '../api.js'
import type { Exec } from '../exec.js'
import type { PhaseName, SessionTotals } from '../contract.js'
import { runnerCode } from '../fingerprint.js'
import { newEvent, type EventSink } from '../sink.js'
import type { RunContainer } from '../container/run-container.js'
import type { SignIn } from '../claude-env.js'
import { classifyRefusal, type Refusal } from '../refusal.js'
import { PHASES } from './agents.js'
import { CODE_MOVED_MARKER } from './run-dir.js'
import {
  CODE_CHECK_COMMAND,
  CODE_CHECK_OUTPUT,
  runProcess,
  StartFailure,
  type ProcessResult,
  type CeilingStop,
  type ProcessTiming,
  type Stopped,
} from './process.js'

export interface PhaseInput {
  runId: string
  phase: PhaseName
  attempt: number
  handoff: string
  worktree: string
  runDir: string
  budgetUsd: number | null
}

export interface PhaseDeps {
  api: BoardApi
  sink: EventSink
  claudeBin: string
  boardUrl: string
  /** `CLAUDE_ALLOW_UNTESTED`: passed to every process. */
  allowUntested: boolean
  /** The runner's code fingerprint at its start. */
  runnerCode: string
  /** The fingerprint now; the real one when absent. */
  currentCode?: () => string
  signal?: AbortSignal
  shutdown?: AbortSignal
  pauseRequested?: () => boolean
  timing?: ProcessTiming
  /** The context ceiling of a Build process, in tokens; none for no ceiling. */
  contextCeiling?: number
  /** Runs the ceiling's git reads; the real one when absent. */
  ceilingExec?: Exec
  /** An isolated run's container. */
  box?: RunContainer
  /** The run's project key, and how its processes sign in. */
  project?: string | null
  signIn?: SignIn
}

/**
 * One phase as the runner keeps it across its processes: one Claude Code session (slice 2
 * spec, §7), its last reported totals, the cost credited to it so far, and whether a process of
 * it was stopped. A checkpoint carries it from one runner to the next.
 */
export interface PhaseRecord {
  runId: string
  phaseId: string
  phase: PhaseName
  attempt: number
  sessionId: string
  baseline: Record<string, SessionTotals>
  reported: Record<string, number>
  interrupted: boolean
  summary: string
}

export interface PhaseResult {
  phaseId: string
  ok: boolean
  summary: string
  sessionId: string | null
  cancelled: boolean
}

/** What one process of a phase came to. */
export interface StepResult {
  record: PhaseRecord
  ok: boolean
  stopped: Stopped
  /** `claude --resume` found no session (spec §3, facts 10 and 12). */
  sessionGone: boolean
  /** The process ended of its own accord and the runner's code had moved by then. */
  codeMoved?: boolean
  /** Something outside the run refused the process (usage limit, sign-in, API error, ...). */
  refusal?: Refusal
  /** Where the process was ended at the context ceiling, when `stopped` is `ceiling`. */
  ceiling?: CeilingStop
}

const DEFAULT_TIMING: ProcessTiming = {
  pauseGraceMs: 60_000,
  stopGraceMs: 10_000,
  markerPollMs: 500,
}

async function step(
  record: PhaseRecord,
  prompt: string,
  resume: boolean,
  input: Pick<PhaseInput, 'worktree' | 'runDir' | 'budgetUsd'>,
  deps: PhaseDeps,
): Promise<StepResult> {
  const moved = () => {
    try {
      return (deps.currentCode ?? runnerCode)() !== deps.runnerCode
    } catch {
      // A pull caught removing a file: blocked as moved code, so Resume continues the run.
      return true
    }
  }
  const mark = () => writeFileSync(join(input.runDir, CODE_MOVED_MARKER), '')
  if (moved()) {
    mark()
    throw new StartFailure(CODE_CHECK_COMMAND, CODE_CHECK_OUTPUT)
  }
  const token = await deps.api.issueToken(record.runId)
  let result: ProcessResult
  try {
    result = await runProcess(
      {
        runId: record.runId,
        phaseId: record.phaseId,
        phase: record.phase,
        attempt: record.attempt,
        prompt,
        sessionId: record.sessionId,
        resume,
        worktree: input.worktree,
        runDir: input.runDir,
        budgetUsd: input.budgetUsd,
        baseline: record.baseline,
        token,
        project: deps.project ?? null,
      },
      {
        sink: deps.sink,
        claudeBin: deps.claudeBin,
        boardUrl: deps.boardUrl,
        allowUntested: deps.allowUntested,
        runnerCode: deps.runnerCode,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(deps.shutdown === undefined ? {} : { shutdown: deps.shutdown }),
        ...(deps.pauseRequested === undefined ? {} : { pauseRequested: deps.pauseRequested }),
        ...(deps.contextCeiling === undefined ? {} : { contextCeiling: deps.contextCeiling }),
        ...(deps.ceilingExec === undefined ? {} : { ceilingExec: deps.ceilingExec }),
        ...(deps.box === undefined ? {} : { box: deps.box }),
        ...(deps.signIn === undefined ? {} : { signIn: deps.signIn }),
        ...(deps.timing ?? DEFAULT_TIMING),
      },
    )
  } finally {
    await deps.api.retire(token).catch(() => undefined)
  }
  const { normalizer } = result
  const reported = { ...record.reported }
  for (const [model, usd] of Object.entries(normalizer.reportedCost()))
    reported[model] = (reported[model] ?? 0) + usd
  const next: PhaseRecord = {
    ...record,
    sessionId: normalizer.sessionId ?? record.sessionId,
    baseline: normalizer.totals() ?? record.baseline,
    reported,
    interrupted: record.interrupted || result.interrupted,
    // An interrupted turn's result carries no text: the earlier summary stands, as in help.ts.
    summary: normalizer.result?.text || record.summary,
  }
  const ok = result.exitCode === 0 && normalizer.result !== null && !normalizer.result.isError
  const codeMoved = result.stopped === 'no' && moved()
  if (codeMoved) mark()
  const refusal = classifyRefusal(normalizer, {
    exitCode: result.exitCode,
    stopped: result.stopped,
    interrupted: result.interrupted,
    stderrTail: result.stderrTail,
  })
  return {
    record: next,
    ok,
    stopped: result.stopped,
    // A turn the runner stopped before its first reply looks like a missing session
    // (`error_during_execution`, 0 turns); only a process the runner did not stop is one.
    sessionGone: !result.interrupted && normalizer.sessionGone,
    ...(codeMoved ? { codeMoved } : {}),
    ...(refusal === null
      ? {}
      : {
          refusal:
            refusal.kind === 'sign_in' &&
            result.account !== undefined &&
            result.account !== 'machine'
              ? { ...refusal, account: result.account }
              : refusal,
        }),
    ...(result.stopped === 'ceiling' && result.ceiling !== null ? { ceiling: result.ceiling } : {}),
  }
}

/** The `base_commits` of a Build's `phase_start` payload; nothing when the phase has none. */
const commitsOf = (baseCommits: readonly string[] | undefined) =>
  baseCommits === undefined ? {} : { base_commits: [...baseCommits] }

/** The worktree of a spec phase's `phase_start`, which the board records while the run runs. */
const worktreeOf = (phase: PhaseName, worktree: string) =>
  phase === 'spec' ? { worktree_path: worktree } : {}

/** Starts a phase on a new session: its `phase_start`, then its first process. */
export async function startPhase(
  input: PhaseInput,
  deps: PhaseDeps,
  ids: { phaseId?: string; sessionId?: string } = {},
  baseCommits?: readonly string[],
): Promise<StepResult> {
  const config = PHASES[input.phase]
  const record: PhaseRecord = {
    runId: input.runId,
    phaseId: ids.phaseId ?? randomUUID(),
    phase: input.phase,
    attempt: input.attempt,
    sessionId: ids.sessionId ?? randomUUID(),
    baseline: {},
    reported: {},
    interrupted: false,
    summary: '',
  }
  await deps.sink.send([
    newEvent(
      {
        runId: input.runId,
        phaseId: record.phaseId,
        agent: config.agent,
        type: 'phase_start',
        model: config.model,
      },
      {
        payload: {
          name: input.phase,
          attempt: input.attempt,
          session_id: record.sessionId,
          ...commitsOf(baseCommits),
          ...worktreeOf(input.phase, input.worktree),
        },
      },
    ),
  ])
  return step(record, input.handoff, false, input, deps)
}

/** Resumes a phase's session with `message`, in the same phase row (spec §6). */
export async function continuePhase(
  record: PhaseRecord,
  message: string,
  input: Pick<PhaseInput, 'worktree' | 'runDir' | 'budgetUsd'>,
  deps: PhaseDeps,
  baseCommits?: readonly string[],
): Promise<StepResult> {
  const config = PHASES[record.phase]
  await deps.sink.send([
    newEvent(
      {
        runId: record.runId,
        phaseId: record.phaseId,
        agent: config.agent,
        type: 'phase_start',
        model: config.model,
      },
      {
        payload: {
          name: record.phase,
          attempt: record.attempt,
          session_id: record.sessionId,
          resumed: true,
          ...commitsOf(baseCommits),
          ...worktreeOf(record.phase, input.worktree),
        },
      },
    ),
  ])
  return step(record, message, true, input, deps)
}

/**
 * Starts a phase again on a new session, in the same phase row: its session was killed before
 * writing a message and cannot be resumed (spec §3, fact 12). A plain `phase_start` creates the
 * row if it never reached the board; the resumed one records the new session on it.
 */
export async function restartPhase(
  record: PhaseRecord,
  handoff: string,
  input: Pick<PhaseInput, 'worktree' | 'runDir' | 'budgetUsd'>,
  deps: PhaseDeps,
  baseCommits?: readonly string[],
): Promise<StepResult> {
  const config = PHASES[record.phase]
  const fresh: PhaseRecord = { ...record, sessionId: randomUUID(), baseline: {}, reported: {} }
  const base = {
    runId: record.runId,
    phaseId: record.phaseId,
    agent: config.agent,
    type: 'phase_start' as const,
    model: config.model,
  }
  const payload = {
    name: record.phase,
    attempt: record.attempt,
    session_id: fresh.sessionId,
    ...commitsOf(baseCommits),
    ...worktreeOf(record.phase, input.worktree),
  }
  await deps.sink.send([
    newEvent(base, { payload }),
    newEvent(base, { payload: { ...payload, resumed: true } }),
  ])
  return step(fresh, handoff, false, input, deps)
}

/**
 * Continues a phase on a new session after one ended at the context ceiling, in the same phase
 * row: `record` already names the new session and an empty baseline, and keeps the costs reported
 * and the interrupted flag. One `phase_start` records the new session; it is started afresh.
 */
export async function rolloverPhase(
  record: PhaseRecord,
  handoff: string,
  input: Pick<PhaseInput, 'worktree' | 'runDir' | 'budgetUsd'>,
  deps: PhaseDeps,
  baseCommits?: readonly string[],
): Promise<StepResult> {
  const config = PHASES[record.phase]
  await deps.sink.send([
    newEvent(
      {
        runId: record.runId,
        phaseId: record.phaseId,
        agent: config.agent,
        type: 'phase_start',
        model: config.model,
      },
      {
        payload: {
          name: record.phase,
          attempt: record.attempt,
          session_id: record.sessionId,
          resumed: true,
          ...commitsOf(baseCommits),
          ...worktreeOf(record.phase, input.worktree),
        },
      },
    ),
  ])
  return step(record, handoff, false, input, deps)
}

/** Ends a phase: its cost as the sum of its processes' shares, and whether one was stopped. */
export async function endPhase(record: PhaseRecord, ok: boolean, deps: PhaseDeps): Promise<void> {
  const config = PHASES[record.phase]
  await deps.sink.send([
    newEvent(
      { runId: record.runId, phaseId: record.phaseId, agent: config.agent, type: 'phase_end' },
      {
        payload: {
          status: ok ? 'succeeded' : 'failed',
          summary_md: record.summary,
          reported_cost: record.reported,
          session_id: record.sessionId,
          ...(record.interrupted ? { interrupted: true } : {}),
        },
      },
    ),
  ])
}

/** Slice 1's whole phase in one call: start it, let its one process run, end it. */
export async function runPhase(input: PhaseInput, deps: PhaseDeps): Promise<PhaseResult> {
  const { record, ok, stopped } = await startPhase(input, deps)
  const cancelled = stopped === 'cancelled'
  await endPhase(record, ok && !cancelled, deps)
  return {
    phaseId: record.phaseId,
    ok: ok && !cancelled,
    summary: record.summary,
    sessionId: record.sessionId,
    cancelled,
  }
}
