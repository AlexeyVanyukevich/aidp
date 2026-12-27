import type { PhaseName, Stage } from './contract.js'
import { ApiError } from './api.js'

/**
 * Why a run, or a round of it, failed. The runner's own copy of the board's list: a runner test
 * compares the two, so they cannot drift apart unseen.
 */
export const FAILURE_CAUSES = [
  'phase_failed',
  'verify_failed',
  'attempt_limit',
  'no_commit',
  'no_change',
  'test_command',
  'files_gate',
  'base_conflict',
  'build_stopped',
  'git_step',
  'start_failed',
  'board_refused',
  'worktree_gone',
  'pr_closed',
  'cancelled',
  'runner_lost',
  'runner_removed',
  'member_removed',
  'other',
] as const
export type FailureCause = (typeof FAILURE_CAUSES)[number]

/** The `failure` object of a `run_end`, and the payload of a `run_failure` event. */
export interface Failure {
  cause: FailureCause
  stage: Stage | null
  phase: PhaseName | null
  attempt: number | null
  phase_id: string | null
  reason: string
  detail: unknown
}

/** What a path says of its failure; the run's state fills in the rest. */
export interface FailureInput {
  cause: FailureCause
  reason: string
  stage?: Stage | null
  phase?: PhaseName | null
  attempt?: number | null
  detail?: unknown
}

/** What an `End` carries besides its reason. */
export type EndFailure = Omit<FailureInput, 'reason'>

/** A refusal of the board, as a sentence for the owner and the detail behind it. */
export function boardRefusal(error: ApiError): FailureInput {
  const match = /^([A-Z]+) (\S+) answered \d+:/.exec(error.message)
  const method = match?.[1] ?? 'request'
  const path = match?.[2] ?? ''
  const body = error.body as { error?: unknown; message?: unknown } | undefined
  const code = typeof body?.error === 'string' ? body.error : null
  const message = typeof body?.message === 'string' ? body.message : null
  const answer = [code, message].filter((part) => part !== null).join(': ')
  return {
    cause: 'board_refused',
    reason: `The board refused the runner's request ${method} ${path} with HTTP ${error.status}${answer === '' ? '' : `: ${answer}`}`,
    detail: { method, path, status: error.status, body: error.body ?? null },
  }
}
