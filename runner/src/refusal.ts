import type { Stopped } from './phases/process.js'
import type { StreamNormalizer } from './stream/normalize.js'

export const REFUSAL_KINDS = [
  'usage_limit',
  'sign_in',
  'billing',
  'api_error',
  'no_result',
] as const
export type RefusalKind = (typeof REFUSAL_KINDS)[number]
export type RefusalWindow = 'five_hour' | 'seven_day'

/** How a `claude` process was refused by something outside the run. */
export interface Refusal {
  kind: RefusalKind
  message: string
  api_status: number | null
  window: RefusalWindow | null
  resets_at: string | null
  /** The Claude account a refused sign-in used; absent for the machine's login. */
  account?: string
}

export interface Ended {
  exitCode: number
  stopped: Stopped
  interrupted: boolean
  stderrTail: string
}

const SIGN_IN_TEXT = /^Failed to authenticate/

const resetOf = (seconds: number | null): string | null =>
  seconds === null ? null : new Date(seconds * 1000).toISOString()

/**
 * How one process ended: a refusal, or null when nothing outside the run refused it. A process
 * the runner stopped, an ok process, a gone session and the budget's own limits are never one.
 * The kinds are tried in the order of the spec's R1.
 */
export function classifyRefusal(
  stream: Pick<StreamNormalizer, 'result' | 'rejected' | 'synthetic' | 'sessionGone'>,
  ended: Ended,
): Refusal | null {
  if (ended.stopped !== 'no' || ended.interrupted) return null
  const { result, synthetic } = stream
  if (ended.exitCode === 0 && result !== null && !result.isError) return null
  if (stream.sessionGone) return null
  if (result?.subtype === 'error_max_turns' || result?.subtype === 'error_max_budget_usd')
    return null
  const message = (result?.text ?? '') || synthetic?.text || ended.stderrTail
  const status = result?.apiErrorStatus ?? null
  const make = (kind: RefusalKind, limit = false): Refusal => ({
    kind,
    message,
    api_status: status,
    window: limit ? (stream.rejected?.window ?? null) : null,
    resets_at: limit ? resetOf(stream.rejected?.resetsAt ?? null) : null,
  })
  if (status === 429) return make('usage_limit', true)
  if (
    (result !== null && SIGN_IN_TEXT.test(result.text)) ||
    status === 401 ||
    synthetic?.error === 'authentication_failed'
  )
    return make('sign_in')
  if (synthetic?.error === 'billing_error') return make('billing')
  // Only an error that may pass is waited out: a 4xx (an invalid or oversized request) would
  // be refused the same way on every retry and every Resume, so it fails the phase.
  const transient = status === null || status >= 500
  if (transient && (result?.terminalReason === 'api_error' || synthetic?.apiError === true))
    return make('api_error')
  if (result === null) return make('no_result')
  return null
}
