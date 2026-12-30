import { ValidationError } from '../../shared/errors.js'
import {
  PHASE_NAMES,
  CANNOT_RUN_MISSING,
  FAILURE_CAUSES,
  REFUSAL_KINDS,
  REFUSAL_WINDOWS,
  STAGES,
  type Block,
  type Checkpoint,
  type PhaseName,
  type SessionTotals,
} from '../../shared/vocabulary.js'
import type { FailureRecord } from '../runs/run-failure.repository.js'
import type { RunnerEvent } from './runner.schemas.js'

/** A failed step's output is kept to its end, where the error usually is. */
export const BLOCK_OUTPUT_LIMIT = 8_000

export type Effect =
  | {
      kind: 'phase_start'
      phaseId: string
      name: PhaseName
      attempt: number
      agent: string
      model: string
      sessionId: string | null
      /** A spec phase's worktree, which the server records while the run runs. */
      worktreePath: string | null
      at: Date
    }
  | {
      kind: 'phase_end'
      phaseId: string
      status: 'succeeded' | 'failed'
      summary: string | null
      reportedCost: Record<string, number> | null
      sessionId: string | null
      interrupted: boolean
      at: Date
    }
  /** A phase that paused or was blocked runs again, in the same row. */
  | {
      kind: 'phase_resume'
      phaseId: string
      sessionId: string | null
      worktreePath: string | null
      at: Date
    }
  | { kind: 'checkpoint'; checkpoint: Checkpoint }
  | { kind: 'block'; block: Block }
  /** The runner's plan gate; agents ask through the MCP tool instead. */
  | {
      kind: 'plan_approval'
      approvalId: string
      phaseId: string
      question: string
      contextMd: string | null
    }
  /** A failure that did not end the run: a round that went on, or a block. */
  | { kind: 'run_failure'; eventId: string; failure: FailureRecord; at: Date }
  /** The name the run's branch has on origin, because the usual one was taken. */
  | { kind: 'branch_named'; branch: string }
  | {
      kind: 'run_end'
      eventId: string
      /** The failure the runner says ended the run; an older runner sends none. */
      failure: FailureRecord | null
      /**
       * `drafted`: a spec run's phase succeeded; the server checks it saved a version.
       * `suggested`: a title or rephrase run's phase succeeded; the server checks it stored a suggestion.
       */
      outcome: 'review' | 'drafted' | 'suggested' | 'failed' | 'cancelled'
      reason: string | null
      prNumber: number | null
      prUrl: string | null
      branch: string | null
      /** A continuing run's end because its pull request was merged or closed. */
      prState?: 'MERGED' | 'CLOSED'
      worktreePath: string | null
      at: Date
    }

function bad(event: RunnerEvent, why: string): never {
  throw new ValidationError(`Invalid ${event.type} payload: ${why}`, { event_id: event.id })
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isCount = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

function sessionOf(event: RunnerEvent, value: unknown): Checkpoint['session'] {
  if (value === null) return null
  if (!isObject(value) || typeof value.id !== 'string') bad(event, 'session must be an object')
  const baseline: Record<string, SessionTotals> = {}
  for (const [model, totals] of Object.entries(isObject(value.baseline) ? value.baseline : {})) {
    const keys = ['input', 'output', 'cache_read', 'cache_write', 'usd'] as const
    if (!isObject(totals) || !keys.every((key) => isCount(totals[key])))
      bad(event, `session.baseline.${model} is not usage`)
    baseline[model] = {
      input: totals.input as number,
      output: totals.output as number,
      cache_read: totals.cache_read as number,
      cache_write: totals.cache_write as number,
      usd: totals.usd as number,
    }
  }
  return {
    id: value.id,
    baseline,
    reported: costMap(event, value.reported) ?? {},
    ...(value.interrupted === true ? { interrupted: true } : {}),
  }
}

function checkpointOf(event: RunnerEvent): Checkpoint {
  const p = event.payload
  const stage = STAGES.find((known) => known === p.stage)
  if (stage === undefined) bad(event, 'stage is not a stage')
  if (typeof p.attempt !== 'number' || !Number.isInteger(p.attempt) || p.attempt < 1)
    bad(event, 'attempt must be 1 or more')
  return {
    stage,
    attempt: p.attempt,
    phase_id: text(p.phase_id),
    session: sessionOf(event, p.session ?? null),
    head: text(p.head),
    plan_artifact_id: text(p.plan_artifact_id),
    failing_report_id: text(p.failing_report_id),
  }
}

const isoTime = (value: string) =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
  !Number.isNaN(Date.parse(value))

type CommandFacts = Pick<Block, 'exit_code' | 'timed_out' | 'timeout_seconds' | 'slept_ms'>

/** What a block says of the setup or test command it was raised on; a field not sent is left off. */
function commandFactsOf(event: RunnerEvent): CommandFacts {
  const { exit_code, timed_out, timeout_seconds, slept_ms } = event.payload
  const facts: CommandFacts = {}
  if (exit_code !== undefined) {
    if (exit_code !== null && !Number.isInteger(exit_code))
      bad(event, 'exit_code must be an integer or null')
    facts.exit_code = exit_code as number | null
  }
  if (timed_out !== undefined) {
    if (typeof timed_out !== 'boolean') bad(event, 'timed_out must be true or false')
    facts.timed_out = timed_out
  }
  if (timeout_seconds !== undefined) {
    if (!Number.isInteger(timeout_seconds) || (timeout_seconds as number) < 1)
      bad(event, 'timeout_seconds must be a positive integer')
    facts.timeout_seconds = timeout_seconds as number
  }
  return { ...facts, ...sleptOf(event, slept_ms) }
}

function sleptOf(event: RunnerEvent, value: unknown): Pick<Block, 'slept_ms'> {
  if (value === undefined) return {}
  if (!Number.isInteger(value) || (value as number) < 0)
    bad(event, 'slept_ms must be an integer of 0 or more')
  return { slept_ms: value as number }
}

/** The runner blocks a run for a failed step or for being stopped; the rest are the sweeper's. */
function blockOf(event: RunnerEvent): Block {
  const p = event.payload
  const stage = p.stage === null ? null : STAGES.find((known) => known === p.stage)
  if (stage === undefined) bad(event, 'stage is not a stage')
  if (p.cause === 'runner_stopped') return { cause: 'runner_stopped', stage }
  if (p.cause === 'refused') {
    const refusal = REFUSAL_KINDS.find((known) => known === p.refusal)
    const message = typeof p.message === 'string' ? p.message : null
    if (refusal === undefined) bad(event, 'refusal is not a kind of refusal')
    if (message === null) bad(event, 'a refusal needs its message')
    const status = p.api_status ?? null
    if (status !== null && !(typeof status === 'number' && Number.isInteger(status)))
      bad(event, 'api_status must be an integer or null')
    const window = p.window ?? null
    if (window !== null && !REFUSAL_WINDOWS.some((known) => known === window))
      bad(event, 'window must be five_hour, seven_day or null')
    const resets = p.resets_at ?? null
    if (resets !== null && !(typeof resets === 'string' && isoTime(resets)))
      bad(event, 'resets_at must be an ISO 8601 time or null')
    const account = p.account
    if (account !== undefined && !(typeof account === 'string' && account.length <= 200))
      bad(event, 'account must be a name')
    return {
      cause: 'refused',
      stage,
      refusal,
      ...(account === undefined ? {} : { account }),
      message: message.slice(-BLOCK_OUTPUT_LIMIT),
      api_status: status,
      window: window === null ? null : (window as 'five_hour' | 'seven_day'),
      resets_at: resets === null ? null : new Date(resets as string).toISOString(),
      ...sleptOf(event, p.slept_ms),
    }
  }
  if (p.cause === 'cannot_run') {
    const missing = CANNOT_RUN_MISSING.find((known) => known === p.missing)
    const message = text(p.message)
    const command = text(p.command)
    const output = text(p.output)
    if (missing === undefined) bad(event, 'missing must be prerequisite or command')
    if (message === null || command === null || output === null)
      bad(event, 'a block for a test command that cannot run needs its message, command and output')
    return {
      cause: 'cannot_run',
      stage,
      missing,
      command,
      message: message.slice(-BLOCK_OUTPUT_LIMIT),
      output: output.slice(-BLOCK_OUTPUT_LIMIT),
      ...sleptOf(event, p.slept_ms),
    }
  }
  if (p.cause !== 'step_failed')
    bad(event, 'the runner blocks only for step_failed, runner_stopped, refused or cannot_run')
  const command = text(p.command)
  const output = text(p.output)
  if (command === null || output === null) bad(event, 'a failed step needs its command and output')
  return {
    cause: 'step_failed',
    stage,
    command,
    output: output.slice(-BLOCK_OUTPUT_LIMIT),
    ...commandFactsOf(event),
  }
}

/** The runner's `failure` object, checked: a cause outside the list is refused. */
function failureOf(event: RunnerEvent, value: unknown): FailureRecord {
  if (!isObject(value)) bad(event, 'failure must be an object')
  const cause = FAILURE_CAUSES.find((known) => known === value.cause)
  if (cause === undefined) bad(event, 'failure.cause is not a failure cause')
  const stage =
    value.stage === null || value.stage === undefined ? null : STAGES.find((s) => s === value.stage)
  if (stage === undefined) bad(event, 'failure.stage is not a stage')
  const phase =
    value.phase === null || value.phase === undefined
      ? null
      : PHASE_NAMES.find((name) => name === value.phase)
  if (phase === undefined) bad(event, 'failure.phase is not a phase')
  const attempt = value.attempt ?? null
  if (
    attempt !== null &&
    !(typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 1)
  )
    bad(event, 'failure.attempt must be 1 or more')
  const phaseId = value.phase_id ?? null
  if (
    phaseId !== null &&
    !(
      typeof phaseId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(phaseId)
    )
  )
    bad(event, 'failure.phase_id must be a uuid')
  if (typeof value.reason !== 'string' || value.reason.trim() === '')
    bad(event, 'failure.reason must not be empty')
  return {
    cause,
    stage,
    phase,
    attempt,
    phaseId,
    reason: value.reason,
    detail: value.detail ?? null,
  }
}

function costMap(event: RunnerEvent, value: unknown): Record<string, number> | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object') bad(event, 'reported_cost must be an object')
  const result: Record<string, number> = {}
  for (const [model, usd] of Object.entries(value)) {
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0)
      bad(event, `reported_cost.${model} is not a cost`)
    result[model] = usd
  }
  return result
}

/** What a stored event changes beyond its own row. Pure: the service applies it. */
export function effectOf(event: RunnerEvent): Effect | undefined {
  const p = event.payload
  const at = new Date(event.ts)
  switch (event.type) {
    case 'phase_start': {
      const { phase_id: phaseId, agent, model } = event
      const commits = p.base_commits
      if (
        commits !== undefined &&
        !(
          Array.isArray(commits) &&
          commits.length >= 1 &&
          commits.length <= 2 &&
          commits.every((c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c))
        )
      )
        bad(event, 'base_commits must be 1 or 2 full commit hashes')
      const worktree = p.worktree_path
      if (worktree !== undefined && !(typeof worktree === 'string' && worktree !== ''))
        bad(event, 'worktree_path must be a non-empty string')
      const worktreePath = worktree === undefined ? null : (worktree as string)
      if (p.resumed === true) {
        if (phaseId === null) bad(event, 'phase_id is required')
        return { kind: 'phase_resume', phaseId, sessionId: text(p.session_id), worktreePath, at }
      }
      const name = PHASE_NAMES.find((known) => known === p.name)
      const attempt = typeof p.attempt === 'number' && Number.isInteger(p.attempt) ? p.attempt : 0
      if (phaseId === null) bad(event, 'phase_id is required')
      if (name === undefined) bad(event, 'name is not a phase')
      if (attempt < 1) bad(event, 'attempt must be 1 or more')
      if (agent === null || model === null) bad(event, 'agent and model are required')
      return {
        kind: 'phase_start',
        phaseId,
        name,
        attempt,
        agent,
        model,
        sessionId: text(p.session_id),
        worktreePath,
        at,
      }
    }
    case 'phase_end': {
      const phaseId = event.phase_id
      const status = p.status === 'succeeded' || p.status === 'failed' ? p.status : undefined
      if (phaseId === null) bad(event, 'phase_id is required')
      if (status === undefined) bad(event, 'status must be succeeded or failed')
      return {
        kind: 'phase_end',
        phaseId,
        status,
        summary: text(p.summary_md),
        reportedCost: costMap(event, p.reported_cost),
        sessionId: text(p.session_id),
        interrupted: p.interrupted === true,
        at,
      }
    }
    case 'checkpoint':
      return { kind: 'checkpoint', checkpoint: checkpointOf(event) }
    case 'error':
      // An error that blocks the run says so; any other is a timeline entry only.
      return p.blocks === true ? { kind: 'block', block: blockOf(event) } : undefined
    case 'approval_requested': {
      if (p.kind !== 'plan') bad(event, 'the runner raises only the plan gate’s approvals')
      const approvalId = text(p.approval_id)
      const question = text(p.question)
      if (approvalId === null || question === null)
        bad(event, 'approval_id and question are required')
      if (event.phase_id === null) bad(event, 'phase_id is required')
      return {
        kind: 'plan_approval',
        approvalId,
        phaseId: event.phase_id,
        question,
        contextMd: text(p.context_md),
      }
    }
    case 'tool_call': {
      if (event.tool === 'branch_named') {
        const branch = text(p.remote)
        if (branch === null) bad(event, 'remote is required')
        return { kind: 'branch_named', branch }
      }
      return event.tool === 'run_failure'
        ? { kind: 'run_failure', eventId: event.id, failure: failureOf(event, p), at }
        : undefined
    }
    case 'run_end': {
      const outcome =
        p.outcome === 'review' ||
        p.outcome === 'drafted' ||
        p.outcome === 'suggested' ||
        p.outcome === 'failed' ||
        p.outcome === 'cancelled'
          ? p.outcome
          : undefined
      if (outcome === undefined)
        bad(event, 'outcome must be review, drafted, suggested, failed or cancelled')
      const prNumber =
        typeof p.pr_number === 'number' && Number.isInteger(p.pr_number) ? p.pr_number : null
      const prUrl = text(p.pr_url)
      // A runner without the GitHub CLI ends on its pushed branch with neither (AIDP-298).
      if (outcome === 'review' && (prNumber === null) !== (prUrl === null))
        bad(event, 'a review needs both pr_number and pr_url, or neither')
      return {
        kind: 'run_end',
        eventId: event.id,
        failure: p.failure === undefined || p.failure === null ? null : failureOf(event, p.failure),
        outcome,
        reason: text(p.reason),
        prNumber,
        prUrl,
        branch: text(p.branch),
        ...(p.pr_state === 'MERGED' || p.pr_state === 'CLOSED' ? { prState: p.pr_state } : {}),
        worktreePath: text(p.worktree_path),
        at,
      }
    }
    default:
      return undefined
  }
}
