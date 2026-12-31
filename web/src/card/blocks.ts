import { LABELS } from '../board/columns'
import type { Block, Stage, TaskState, TaskView } from '../types'

const DURING: Record<Stage, string> = {
  prepare: 'during preparation',
  spec: 'during the draft',
  plan: 'during Plan',
  build: 'during Build',
  tests: 'during the tests',
  verify: 'during Verify',
  push: 'during the push',
  pr: 'while opening the pull request',
}

/** How a time is written for the owner: their own zone and locale unless a caller fixes them. */
export interface TimeFormat {
  timeZone?: string
  locale?: string
}

const at = (iso: string, format: TimeFormat): string =>
  new Intl.DateTimeFormat(format.locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(format.timeZone === undefined ? {} : { timeZone: format.timeZone }),
  }).format(new Date(iso))

const accountOf = (block: Block): string | undefined => block.account

const WINDOWS = { five_hour: 'five-hour', seven_day: 'seven-day' } as const

/** The words for a block the runner raised because something outside the run refused it. */
function refusedParagraph(block: Block, format: TimeFormat): string {
  const where = block.stage === null ? 'mid-run' : DURING[block.stage]
  const retried = 'three retries failed'
  let text = ''
  switch (block.refusal) {
    case 'usage_limit': {
      const window = block.window == null ? 'a usage' : `the ${WINDOWS[block.window]} usage`
      const reset = block.resets_at == null ? '' : `, which resets ${at(block.resets_at, format)}`
      const then =
        block.resumes_at === undefined
          ? 'Resume works once the limit has reset.'
          : 'The board resumes it then.'
      text =
        block.window == null && block.resets_at == null
          ? `Claude Code refused the run ${where}: a limit was reached. Resume works once the limit has reset.`
          : `Claude Code refused the run ${where} on ${window} limit${reset}. ${then}`
      break
    }
    case 'sign_in':
      text =
        accountOf(block) === undefined
          ? `Claude Code's sign-in failed ${where}. Sign in again, then Resume.`
          : `The Claude account "${accountOf(block)}" was refused ${where}. Its token may have expired or been revoked. Replace it on the board's Settings page, or choose another account for the project, then Resume.`
      break
    case 'billing':
      text = `The API key's account refused the run ${where}. Settle its credit or spend limit, then Resume.`
      break
    case 'api_error':
      text = `The Claude API returned an error${block.api_status == null ? '' : ` (status ${block.api_status})`} ${where}, and ${retried}.`
      break
    case 'no_result':
    case undefined:
      text = `The Claude Code process ended without a result ${where}, and ${retried}.`
  }
  return text
}

const said = (block: Block): string => `Claude Code said: ${block.message ?? ''}`

const refusedText = (block: Block, format: TimeFormat): string =>
  `${refusedParagraph(block, format)} ${said(block)}`

/** The command of the start failure a sign-in that cannot be settled makes; its output is the card's text. */
export const SIGN_IN_COMMAND = 'Claude sign-in'

/** A block's paragraph and, for a refused block, Claude Code's message apart under it (the drawer). */
export function blockParts(
  block: Block,
  format: TimeFormat = {},
): { paragraph: string; message: string | null } {
  if (block.cause === 'refused')
    return { paragraph: refusedParagraph(block, format), message: said(block) }
  return { paragraph: blockText(block, format), message: null }
}

/** Whether the drawer offers a block's command output: not for a sign-in block, whose text is it. */
export const offersOutput = (block: Block): boolean =>
  block.output !== undefined &&
  block.output !== '' &&
  !(block.cause === 'step_failed' && block.command === SIGN_IN_COMMAND)

/** A time in whole seconds, at least one, written in `h`, `min` and `s` with no zero unit. */
function duration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000))
  const units: [number, string][] = [
    [Math.floor(total / 3600), 'h'],
    [Math.floor(total / 60) % 60, 'min'],
    [total % 60, 's'],
  ]
  return units
    .filter(([value]) => value > 0)
    .map(([value, unit]) => `${value} ${unit}`)
    .join(' ')
}

/** The sentence about a sleep under a blocked card's reason; null when nothing was slept. */
export const sleptText = (block: Block): string | null =>
  block.slept_ms === undefined || block.slept_ms <= 0
    ? null
    : `The machine slept for ${duration(block.slept_ms)} while the command ran.`

/** A failed step: it timed out, it exited with a code, or neither is known. */
function failedStepText(block: Block): string {
  const command = block.command ?? 'a git or gh command'
  if (block.timed_out === true)
    return block.timeout_seconds === undefined
      ? `This step failed: ${command}`
      : `This step timed out at its ${duration(block.timeout_seconds * 1000)} limit: ${command}`
  if (typeof block.exit_code === 'number')
    return `This step failed with exit code ${block.exit_code}: ${command}`
  return `This step failed: ${command}`
}

/** Why a card is blocked, in the words of the slice 2 spec's §8. */
export function blockText(block: Block, format: TimeFormat = {}): string {
  if (block.cause === 'refused') return refusedText(block, format)
  if (block.cause === 'cannot_run') {
    const command = block.command ?? 'the test command'
    // A Start task's setup command blocks the same way; the runner's first line says which it was.
    const which = block.output?.startsWith('the setup command ') ? 'setup' : 'test'
    return block.missing === 'command'
      ? `The test command \`${command}\` does not exist in this repository: ${block.message ?? ''} Change the test command, then Resume.`
      : `The ${which} command \`${command}\` could not run during the tests: ${block.message ?? ''} Fix this machine, then Resume.`
  }
  if (block.cause === 'runner_lost') return 'The runner stopped sending heartbeats.'
  if (block.cause === 'step_failed' && block.command === SIGN_IN_COMMAND && block.output)
    return block.output
  if (block.cause === 'step_failed') return failedStepText(block)
  if (block.cause === 'runner_stopped')
    return `The runner was stopped ${block.stage === null ? 'mid-run' : DURING[block.stage]}.`
  return 'The question went unanswered for 48 hours. Answer it in Approvals.'
}

/** Whether the card offers Allow files: a block at the tests stage that a step failed. */
export function allowFilesOffered(state: TaskState, block: Block | null): boolean {
  return state === 'blocked' && block?.cause === 'step_failed' && block.stage === 'tests'
}

/** The reasons the server gives for a refused path, in words. */
const ALLOW_REASON: Record<string, string> = {
  blank: 'the path is blank',
  worktree_root: 'the worktree root is too wide; name a directory ending with /, or the files',
  absolute: 'the path must be relative to the worktree',
  outside: 'the path leaves the worktree',
  directory_without_slash: 'a directory ends with /',
  env_file: 'a secrets file cannot be allowed',
  migration: 'a migration cannot be allowed here; undo it in the worktree',
  too_long: 'the path is longer than 300 characters',
}

/** The Allow files field's error for a refusal that names `files`. */
export function allowRefusal(details: Record<string, unknown> | undefined): string | undefined {
  if (details?.['field'] !== 'files') return undefined
  const path = typeof details['path'] === 'string' ? details['path'] : ''
  const reason = typeof details['reason'] === 'string' ? details['reason'] : ''
  return `${path}: ${ALLOW_REASON[reason] ?? reason.replaceAll('_', ' ')}`
}

/** The paths in the field: its non-blank lines, trimmed. */
export const filesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

/** The sentence that announces an allowance. */
export const allowedText = (count: number): string =>
  `Allowed ${count} ${count === 1 ? 'file' : 'files'} for this run. Commit the fix in the worktree, then Resume.`

/** The field's text with each suggested path it does not hold yet added as a line. */
export function withSuggestedFiles(text: string, files: string[]): string {
  const held = new Set(filesOf(text))
  const added = [...new Set(files)].filter((file) => !held.has(file))
  if (added.length === 0) return text
  return `${text === '' || text.endsWith('\n') ? text : `${text}\n`}${added.join('\n')}`
}

/** The state line's actions a card offers besides Move up and Move down. */
export function actionsFor(
  state: TaskState,
  block: Block | null,
  planToKeep: TaskView['plan_to_keep'] = null,
  /** A Ready card with no queued run: it offers Start run, not Cancel run. */
  awaitingStart = false,
  /** A Ready card whose queued run continues a pull request: Mark done would leave it open. */
  continuingPr = false,
): {
  markDone: boolean
  resume: boolean
  cancel: boolean
  rerun: boolean
  rerunKeep: boolean
  redraft: boolean
  startRun: boolean
} {
  return {
    markDone:
      ['review', 'backlog', 'spec_review', 'failed'].includes(state) ||
      (state === 'ready' && !continuingPr),
    startRun: state === 'ready' && awaitingStart,
    // An expired question is answered in Approvals, not resumed past (spec §2).
    resume: state === 'blocked' && block?.cause !== 'approval_expired',
    cancel:
      (state === 'ready' ? !awaitingStart : false) ||
      ['spec_draft', 'running', 'needs_approval', 'blocked'].includes(state),
    // "Re-run and plan again" is always there on a Failed card; keeping needs a plan to keep.
    rerun: state === 'failed',
    rerunKeep: state === 'failed' && planToKeep !== null,
    // A spec found wrong after a failed run goes back to the spec-writer (AIDP-55).
    redraft: state === 'failed',
  }
}

/** The decisions a card offers help for, besides a waiting question's own. */
export type CardDecision = 'spec_review' | 'stopped_run' | 'mark_done' | 'proposal' | 'pull_request'

/** Which decisions offer help on a card in this state (the server's `offered`, less a question). */
export function decisionsFor(
  state: TaskState,
  block: Block | null,
  openProposals: number,
  hasPullRequest: boolean,
  /** A Ready card whose queued run continues a pull request: Mark done is refused there. */
  continuingPr = false,
): CardDecision[] {
  const found: CardDecision[] = []
  if (state === 'spec_review') found.push('spec_review')
  if (state === 'failed' || (state === 'blocked' && block?.cause !== 'approval_expired'))
    found.push('stopped_run')
  if (
    ['backlog', 'spec_review', 'review', 'failed'].includes(state) ||
    (state === 'ready' && !continuingPr)
  )
    found.push('mark_done')
  if (openProposals > 0) found.push('proposal')
  if (state === 'review' && hasPullRequest) found.push('pull_request')
  return found
}

/** A card waiting on a question, or in Spec review, opens on Approvals; one waiting on a proposal, on the Proposals tab. */
export function initialTab(
  task: Pick<TaskView, 'state' | 'block'> & Partial<Pick<TaskView, 'approval'>>,
): string {
  const waiting =
    task.state === 'needs_approval' ||
    (task.state === 'blocked' && task.block?.cause === 'approval_expired')
  if (waiting && task.approval?.kind === 'proposal') return 'proposals'
  return waiting || task.state === 'spec_review' ? 'approvals' : 'spec'
}

/**
 * What the card announces when its state changes, whoever changed it: the new state, then what
 * the move means — a question waiting, a draft ready to review, or why a draft did not finish.
 */
export function stateAnnouncement(change: {
  key: string
  from: TaskState
  to: TaskState
  /** The task's newest spec version, read after the move. */
  latestVersion: number | null
  draftFailure: string | null
  /** The card's block, read after the move. */
  block?: Block | null
}): string {
  const { key, from, to } = change
  const moved = `${key} is now in ${LABELS[to]}.`
  // A refusal, a test command that cannot run, a timeout or a sleep says why the card stopped.
  const block = to === 'blocked' ? change.block : null
  if (block) {
    const slept = sleptText(block)
    const says =
      block.cause === 'refused' ||
      block.cause === 'cannot_run' ||
      (block.cause === 'step_failed' && block.timed_out === true)
    if (slept !== null) {
      const reason = blockText(block)
      return `${moved} ${reason}${reason.endsWith('.') ? '' : '.'} ${slept}`
    }
    if (says) return `${moved} ${blockText(block)}`
  }
  if (to === 'needs_approval') return `${moved} ${key} has a question waiting in Approvals.`
  if (from !== 'spec_draft') return moved
  if (change.draftFailure !== null)
    return `${moved} The last draft did not finish: ${change.draftFailure}.`
  if (to === 'spec_review' && change.latestVersion !== null)
    return `${moved} v${change.latestVersion} is ready to review in Approvals.`
  return moved
}

/** The PR line's status word: a recorded failure or a Failed card reads closed, a Done card merged. */
export function prStatus(state: TaskState, failureReason: string | null): string {
  // A card back in Review after a continuing run failed keeps its pull request open.
  if (state === 'review') return 'open'
  if (failureReason !== null || state === 'failed') return 'closed'
  return state === 'done' ? 'merged' : 'open'
}

/** Whether the PR tab offers Send back with changes: a card in Review with a pull request. */
export function sendBackShown(state: TaskState, hasPullRequest: boolean): boolean {
  return state === 'review' && hasPullRequest
}
