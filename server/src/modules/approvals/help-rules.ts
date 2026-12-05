import type {
  ApprovalKind,
  BatchSuggest,
  HelpMode,
  HelpResult,
  HelpStatus,
  ProposalOutcome,
  QuestionHelpMode,
} from '../../shared/vocabulary.js'
import { missingLabels, TITLE_LIMIT } from '../proposals/proposal.rules.js'
import { allowPathReason } from './allow-path-rules.js'
import { STOPPED_RUN_ACTIONS } from './decision-rules.js'
import type { ApprovalOption, BatchQuestion, Finding } from './approval-rules.js'

/**
 * The rules of a help (AIDP-9 spec): what a helper may save, which question a help is for, and
 * when a request is current. Pure: no database, no clock.
 */

export const HELP_LIMITS = {
  text: 4_000,
  part: 4_000,
  /** The longest a failure reason is kept. */
  reason: 500,
} as const

/** Heartbeats missing this long, and a running help is lost (the same window as a run's). */
export const HELP_LOST_AFTER_MS = 90_000

/** At most this many helps run at once on one runner, beside its run. */
export const HELP_SLOTS = 3

/** What a helper's save may carry; every field optional, the rules say which are needed. */
export interface HelpResultInput {
  option_id?: string | undefined
  text?: string | undefined
  reasoning?: string | undefined
  unsure?: string | undefined
  asked?: string | undefined
  matters?: string | undefined
  leads_to?: string | undefined
  answers?: BatchAnswerInput[] | undefined
}

/** One question's answer in a whole-batch suggestion. */
export interface BatchAnswerInput {
  question_id: string
  option_id?: string | undefined
  text?: string | undefined
  reasoning?: string | undefined
  unsure?: string | undefined
}

const blank = (text: string | undefined | null) =>
  text === undefined || text === null || text.trim() === ''

/** Whether the owner's answer form is showing this request: open, or expired on a Blocked card. */
export function isCurrent(approval: {
  status: string
  taskState: string
  blockCause: string | null
}): boolean {
  return (
    approval.status === 'open' ||
    (approval.status === 'expired' &&
      approval.taskState === 'blocked' &&
      approval.blockCause === 'approval_expired')
  )
}

/** A question to help with: the request's own, or one of a batch. */
export interface HelpQuestion {
  question: string
  context_md: string | null
  options: ApprovalOption[]
  recommendation: string | null
}

/** The question a help is for, or null when the index names none. */
export function questionOf(
  approval: {
    kind: ApprovalKind
    question: string
    context_md: string | null
    options: ApprovalOption[]
    recommendation: string | null
    questions: BatchQuestion[] | null
  },
  index: number | null,
): HelpQuestion | null {
  if (approval.kind === 'questions') {
    const asked = index === null ? undefined : (approval.questions ?? [])[index]
    return asked === undefined ? null : asked
  }
  return index === null ? approval : null
}

/** What a saved result must be. The first finding names the field to fix. */
export function checkHelpResult(
  mode: Exclude<QuestionHelpMode, 'suggest_all' | 'review_plan'>,
  options: ApprovalOption[],
  input: HelpResultInput,
  /** The request's kind. */
  kind?: ApprovalKind,
): Finding[] {
  const findings: Finding[] = []
  const long = (field: string, value: string | undefined, limit: number) => {
    if (value !== undefined && value.length > limit) findings.push({ field, code: 'too_long' })
  }
  if (input.answers !== undefined) findings.push({ field: 'answers', code: 'not_allowed' })
  if (mode === 'suggest') {
    if (input.option_id === undefined && blank(input.text))
      findings.push({ field: 'option_id', code: 'required' })
    if (input.option_id !== undefined && !options.some((option) => option.id === input.option_id))
      findings.push({ field: 'option_id', code: 'unknown_option' })
    if (blank(input.reasoning)) findings.push({ field: 'reasoning', code: 'required' })
    if (blank(input.unsure)) findings.push({ field: 'unsure', code: 'required' })
    for (const field of ['asked', 'matters', 'leads_to'] as const)
      if (input[field] !== undefined) findings.push({ field, code: 'not_allowed' })
    long('text', input.text, HELP_LIMITS.text)
    long('reasoning', input.reasoning, HELP_LIMITS.part)
    long('unsure', input.unsure, HELP_LIMITS.part)
    return findings
  }
  for (const field of ['option_id', 'text', 'reasoning', 'unsure'] as const)
    if (input[field] !== undefined) findings.push({ field, code: 'not_allowed' })
  for (const field of ['asked', 'matters', 'leads_to'] as const) {
    if (blank(input[field])) findings.push({ field, code: 'required' })
    long(field, input[field], HELP_LIMITS.part)
  }
  return findings
}

/** The result as it is stored: only the fields of its mode. */
export function resultOf(
  mode: Exclude<QuestionHelpMode, 'suggest_all' | 'review_plan'>,
  input: HelpResultInput,
): HelpResult {
  if (mode === 'explain')
    return {
      mode,
      asked: (input.asked ?? '').trim(),
      matters: (input.matters ?? '').trim(),
      leads_to: (input.leads_to ?? '').trim(),
    }
  return {
    mode,
    ...(input.option_id === undefined ? {} : { option_id: input.option_id }),
    ...(blank(input.text) ? {} : { text: (input.text ?? '').trim() }),
    reasoning: (input.reasoning ?? '').trim(),
    unsure: (input.unsure ?? '').trim(),
  }
}

/**
 * What a whole-batch suggestion must be: every question once, each answer as good as a
 * suggestion for that question alone, and no other result field.
 */
export function checkBatchResult(questions: BatchQuestion[], input: HelpResultInput): Finding[] {
  const findings: Finding[] = []
  const answers = input.answers ?? []
  const seen = new Set<string>()
  for (const answer of answers) {
    if (!questions.some((q) => q.id === answer.question_id))
      findings.push({ field: 'answers', code: 'unknown_question' })
    else if (seen.has(answer.question_id)) findings.push({ field: 'answers', code: 'duplicate' })
    seen.add(answer.question_id)
  }
  if (questions.some((q) => !seen.has(q.id))) findings.push({ field: 'answers', code: 'required' })
  // Each answer is checked as a suggestion for its own question alone.
  answers.forEach(({ question_id: id, ...suggestion }, i) => {
    const own = questions.find((q) => q.id === id)
    if (own === undefined) return
    for (const finding of checkHelpResult('suggest', own.options, suggestion))
      findings.push({ ...finding, field: `answers[${i}].${finding.field}` })
  })
  for (const field of [
    'option_id',
    'text',
    'reasoning',
    'unsure',
    'asked',
    'matters',
    'leads_to',
  ] as const)
    if (input[field] !== undefined) findings.push({ field, code: 'not_allowed' })
  return findings
}

/** The whole-batch result as it is stored: in the batch's order, each answer trimmed. */
export function batchResultOf(questions: BatchQuestion[], input: HelpResultInput): HelpResult {
  const answers = input.answers ?? []
  return {
    mode: 'suggest_all',
    answers: questions.flatMap((question) => {
      const answer = answers.find((a) => a.question_id === question.id)
      if (answer === undefined) return []
      // Trimmed as a suggestion for this question alone is.
      const { mode: _mode, ...suggestion } = resultOf('suggest', answer) as Extract<
        HelpResult,
        { mode: 'suggest' }
      >
      return [{ question_id: question.id, ...suggestion }]
    }),
  }
}

/**
 * What a press of Suggest an answer does: join a whole-batch help already in flight, start one
 * for the whole batch, or suggest for the one question.
 */
export function suggestRoute(input: {
  kind: ApprovalKind
  setting: BatchSuggest
  helps: { question_index: number | null; mode: HelpMode; status: HelpStatus }[]
}): 'in_flight' | 'whole' | 'one' {
  if (input.kind !== 'questions') return 'one'
  if (hasInFlight(input.helps, null, 'suggest_all')) return 'in_flight'
  return input.setting === 'whole' ? 'whole' : 'one'
}

/** A help that still counts as in flight: its button is busy. */
export const IN_FLIGHT: HelpStatus[] = ['queued', 'running']

/** Whether a help of this mode is already in flight for the question. */
export function hasInFlight(
  helps: { question_index: number | null; mode: HelpMode; status: HelpStatus }[],
  index: number | null,
  mode: HelpMode,
): boolean {
  return helps.some(
    (help) =>
      help.question_index === index && help.mode === mode && IN_FLIGHT.includes(help.status),
  )
}

/** Which running helps lost their process: no heartbeat for the window. */
export function lostHelps(
  helps: { id: string; status: HelpStatus; lastHeartbeatAt: Date | null }[],
  now: Date,
): string[] {
  return helps
    .filter(
      (help) =>
        help.status === 'running' &&
        help.lastHeartbeatAt !== null &&
        now.getTime() - help.lastHeartbeatAt.getTime() > HELP_LOST_AFTER_MS,
    )
    .map((help) => help.id)
}

/** What a decision help's save may carry; every field optional, the mode says which are needed. */
export interface DecisionResultInput {
  verdict?: string | undefined
  findings?:
    | {
        kind: string
        where?: string | undefined
        text: string
        file?: string | undefined
        line?: number | undefined
        matters?: string | undefined
        choices?: string[] | undefined
        recommended?: number | undefined
        destination?: string | undefined
        evidence?: string | undefined
        title?: string | undefined
        project?: string | undefined
        edit?: string | undefined
      }[]
    | undefined
  unsure?: string | undefined
  next_step?: string | undefined
  changes?: string | undefined
  requirements?: string | undefined
  left_out?: string | undefined
  why_stopped?: string | undefined
  action?: string | undefined
  files?: string[] | undefined
  reasoning?: string | undefined
  checked_against?: string | undefined
  produced?: string | undefined
  unfinished?: { where?: string | undefined; text: string }[] | undefined
  // The question fields: never allowed in a decision help.
  variant?: string | undefined
  option_id?: string | undefined
  text?: string | undefined
  asked?: string | undefined
  matters?: string | undefined
  leads_to?: string | undefined
  answers?: unknown
}

/** What the board knows when it checks a decision help's result. */
export interface DecisionCheckFacts {
  /** Actions `recommendableActions` gives now. */
  recommendable: readonly string[]
  /** What Mark done reads for the task's state (R11). */
  checkedAgainst: string
  /** The variants a proposal offers now: what an advise help may recommend. */
  offeredVariants?: readonly string[]
  /** Whether `planToKeepFor` finds a plan for the task: what `rerun_keep` needs. */
  planToKeep?: boolean
  /** The task's own project key, and the keys linked to it: where an outside finding may go. */
  ownProject?: string
  linkedProjects?: readonly string[]
}

const DECISION_FIELDS = {
  review: ['findings', 'unsure', 'next_step', 'reasoning'],
  review_plan: ['findings', 'unsure'],
  restate: ['changes', 'requirements', 'left_out'],
  recommend: ['why_stopped', 'action', 'files', 'reasoning', 'unsure'],
  check: ['checked_against', 'produced', 'unfinished', 'unsure'],
  advise: ['variant', 'reasoning', 'unsure'],
  code_review: ['findings', 'unsure', 'next_step', 'reasoning'],
} as const

const ALL_RESULT_FIELDS = [
  'verdict',
  'findings',
  'unsure',
  'next_step',
  'changes',
  'requirements',
  'left_out',
  'why_stopped',
  'action',
  'files',
  'reasoning',
  'checked_against',
  'produced',
  'unfinished',
  'variant',
  'option_id',
  'text',
  'asked',
  'matters',
  'leads_to',
  'answers',
] as const

const ACTION_IDS: readonly string[] = STOPPED_RUN_ACTIONS
const FINDING_KINDS = ['missing', 'contradiction', 'uncheckable', 'risk']
const PLAN_FINDING_KINDS = ['uncovered', 'missing_file', 'risk', 'simpler']
const DESTINATIONS = ['blocker', 'next_gate', 'outside']
const REVIEW_STEP_IDS = ['approve', 'approve_with_note', 'redraft']
const NEXT_STEPS = ['merge', 'merge_and_file', 'fix_by_hand', 'rerun_keep', 'rerun_again']
const EVIDENCE_LIMIT = 500
const CODE_FINDING_KINDS = ['bug', 'breaks', 'duplicate', 'fit', 'test']
const FILE_LIMIT = 300
/** The most paths an Allow files action carries. */
export const ALLOW_FILES_MAX = 50
export type DecisionResultMode =
  'review' | 'review_plan' | 'restate' | 'recommend' | 'check' | 'advise' | 'code_review'
const LIST_LIMIT = 30
const WHERE_LIMIT = 100
const CHOICES_MIN = 2
const CHOICES_MAX = 5
const CHOICE_LIMIT = 200

/** A field to fix in a decision help's result, and why. */
export interface DecisionFinding {
  field: string
  code:
    | 'required'
    | 'not_allowed'
    | 'too_long'
    | 'too_many'
    | 'unknown_kind'
    | 'unknown_verdict'
    | 'unknown_destination'
    | 'unknown_action'
    | 'not_offered'
    | 'wrong_source'
    | 'invalid_line'
    | 'too_few'
    | 'duplicate'
    | 'unknown_choice'
    | 'invalid_path'
}

/** What a decision help's saved result must be. Each finding names the field to fix. */
export function checkDecisionResult(
  mode: DecisionResultMode,
  input: DecisionResultInput,
  facts: DecisionCheckFacts,
): DecisionFinding[] {
  const findings: DecisionFinding[] = []
  const allowed: readonly string[] = DECISION_FIELDS[mode]
  for (const field of ALL_RESULT_FIELDS)
    if (input[field] !== undefined && !allowed.includes(field))
      findings.push({ field, code: 'not_allowed' })
  const text = (field: keyof DecisionResultInput, required: boolean) => {
    const value = input[field] as string | undefined
    if (value === undefined) {
      if (required) findings.push({ field, code: 'required' })
      return
    }
    if (blank(value)) findings.push({ field, code: 'required' })
    else if (value.trim().length > HELP_LIMITS.text) findings.push({ field, code: 'too_long' })
  }
  const items = (
    field: 'findings' | 'unfinished',
    list:
      | {
          kind?: string
          where?: string | undefined
          text: string
          choices?: string[] | undefined
          recommended?: number | undefined
        }[]
      | undefined,
  ) => {
    if (list === undefined) return
    if (list.length > LIST_LIMIT) findings.push({ field, code: 'too_many' })
    for (const item of list) {
      if (blank(item.text)) findings.push({ field, code: 'required' })
      else if (item.text.trim().length > HELP_LIMITS.text)
        findings.push({ field, code: 'too_long' })
      if (item.where !== undefined && item.where.trim().length > WHERE_LIMIT)
        findings.push({ field, code: 'too_long' })
    }
  }
  const choiceFindings = (choices: string[] | undefined, recommended: number | undefined) => {
    const field = 'findings'
    if (choices === undefined) {
      if (recommended !== undefined) findings.push({ field, code: 'not_allowed' })
      return
    }
    if (choices.length < CHOICES_MIN) findings.push({ field, code: 'too_few' })
    if (choices.length > CHOICES_MAX) findings.push({ field, code: 'too_many' })
    const seen = new Set<string>()
    for (const choice of choices) {
      const trimmed = choice.trim()
      if (trimmed === '') findings.push({ field, code: 'required' })
      else if (trimmed.length > CHOICE_LIMIT) findings.push({ field, code: 'too_long' })
      else if (seen.has(trimmed)) findings.push({ field, code: 'duplicate' })
      seen.add(trimmed)
    }
    if (recommended === undefined) findings.push({ field, code: 'required' })
    else if (!Number.isInteger(recommended) || recommended < 0 || recommended >= choices.length)
      findings.push({ field, code: 'unknown_choice' })
  }

  /**
   * The destination, evidence and title every finding of the shared shape carries, and a Review
   * spec next-gate finding's where. An edit is refused on every finding.
   */
  const shapeFinding = (
    item: NonNullable<DecisionResultInput['findings']>[number],
    opts: { where: boolean; nextGate: boolean },
  ) => {
    const field = 'findings'
    const { destination } = item
    if (destination === undefined) findings.push({ field, code: 'required' })
    else if (!DESTINATIONS.includes(destination))
      findings.push({ field, code: 'unknown_destination' })
    else if (destination === 'next_gate' && !opts.nextGate)
      findings.push({ field, code: 'not_offered' })
    if (blank(item.evidence)) findings.push({ field, code: 'required' })
    else if ((item.evidence ?? '').trim().length > EVIDENCE_LIMIT)
      findings.push({ field, code: 'too_long' })
    if (destination === 'outside') {
      if (blank(item.title)) findings.push({ field, code: 'required' })
      else if ((item.title ?? '').trim().length > TITLE_LIMIT)
        findings.push({ field, code: 'too_long' })
      if (missingLabels(item.text ?? '').length > 0) findings.push({ field, code: 'required' })
      if (item.project !== undefined) {
        const offered = [facts.ownProject, ...(facts.linkedProjects ?? [])]
        if (!offered.includes(item.project.trim())) findings.push({ field, code: 'not_offered' })
      }
    } else if (item.title !== undefined || item.project !== undefined)
      findings.push({ field, code: 'not_allowed' })
    if (destination === 'next_gate' && opts.where && blank(item.where))
      findings.push({ field, code: 'required' })
    // A next-gate point goes into the owner's note for the next gate, not into an edit.
    if (item.edit !== undefined) findings.push({ field, code: 'not_allowed' })
  }

  const specItems = (kinds: readonly string[], where: boolean) => {
    const list = input.findings
    if (list === undefined) return
    if (list.length > LIST_LIMIT) findings.push({ field: 'findings', code: 'too_many' })
    for (const item of list) {
      if (!kinds.includes(item.kind)) findings.push({ field: 'findings', code: 'unknown_kind' })
      if (blank(item.text)) findings.push({ field: 'findings', code: 'required' })
      else if (item.text.trim().length > HELP_LIMITS.text)
        findings.push({ field: 'findings', code: 'too_long' })
      if (item.where !== undefined && item.where.trim().length > WHERE_LIMIT)
        findings.push({ field: 'findings', code: 'too_long' })
      shapeFinding(item, { where, nextGate: true })
      choiceFindings(item.choices, item.recommended)
    }
  }

  const codeItems = () => {
    const list = input.findings
    if (list === undefined) return
    if (list.length > LIST_LIMIT) findings.push({ field: 'findings', code: 'too_many' })
    for (const item of list) {
      if (!CODE_FINDING_KINDS.includes(item.kind))
        findings.push({ field: 'findings', code: 'unknown_kind' })
      if (item.where !== undefined) findings.push({ field: 'findings', code: 'not_allowed' })
      if (item.choices !== undefined || item.recommended !== undefined)
        findings.push({ field: 'findings', code: 'not_allowed' })
      shapeFinding(item, { where: false, nextGate: false })
      if (blank(item.file)) findings.push({ field: 'findings', code: 'required' })
      else if ((item.file ?? '').trim().length > FILE_LIMIT)
        findings.push({ field: 'findings', code: 'too_long' })
      if (item.line !== undefined && (!Number.isInteger(item.line) || item.line < 1))
        findings.push({ field: 'findings', code: 'invalid_line' })
      for (const value of [item.text, item.matters]) {
        if (blank(value)) findings.push({ field: 'findings', code: 'required' })
        else if ((value ?? '').trim().length > HELP_LIMITS.text)
          findings.push({ field: 'findings', code: 'too_long' })
      }
    }
  }

  if (mode === 'code_review') {
    codeItems()
    const list = input.findings ?? []
    const blockers = list.filter((item) => item.destination === 'blocker').length
    const outsideCount = list.filter((item) => item.destination === 'outside').length
    const step = input.next_step
    if (step === undefined) findings.push({ field: 'next_step', code: 'required' })
    else if (!NEXT_STEPS.includes(step))
      findings.push({ field: 'next_step', code: 'unknown_action' })
    else if (
      (step === 'merge' && list.length > 0) ||
      (step === 'merge_and_file' && (blockers > 0 || outsideCount === 0)) ||
      (['fix_by_hand', 'rerun_keep', 'rerun_again'].includes(step) && blockers === 0) ||
      (step === 'rerun_keep' && facts.planToKeep !== true)
    )
      findings.push({ field: 'next_step', code: 'not_offered' })
    text('reasoning', true)
    text('unsure', true)
  } else if (mode === 'review' || mode === 'review_plan') {
    specItems(mode === 'review' ? FINDING_KINDS : PLAN_FINDING_KINDS, mode === 'review')
    if (mode === 'review') {
      const list = input.findings ?? []
      const blockers = list.filter((item) => item.destination === 'blocker').length
      const nextGate = list.filter((item) => item.destination === 'next_gate').length
      const step = input.next_step
      if (step === undefined) findings.push({ field: 'next_step', code: 'required' })
      else if (!REVIEW_STEP_IDS.includes(step))
        findings.push({ field: 'next_step', code: 'unknown_action' })
      else if (
        (step === 'approve' && (blockers > 0 || nextGate > 0)) ||
        (step === 'approve_with_note' && (blockers > 0 || nextGate === 0)) ||
        (step === 'redraft' && blockers === 0)
      )
        findings.push({ field: 'next_step', code: 'not_offered' })
      text('reasoning', true)
    }
    text('unsure', true)
  } else if (mode === 'restate') {
    for (const field of ['changes', 'requirements', 'left_out'] as const) text(field, true)
  } else if (mode === 'recommend') {
    text('why_stopped', true)
    text('reasoning', true)
    text('unsure', true)
    if (input.action === undefined) findings.push({ field: 'action', code: 'required' })
    else if (!ACTION_IDS.includes(input.action))
      findings.push({ field: 'action', code: 'unknown_action' })
    else if (!facts.recommendable.includes(input.action))
      findings.push({ field: 'action', code: 'not_offered' })
    if (input.action === 'allow_files') {
      const files = input.files
      if (files === undefined || files.length === 0)
        findings.push({ field: 'files', code: 'required' })
      else if (files.length > ALLOW_FILES_MAX) findings.push({ field: 'files', code: 'too_many' })
      else if (files.some((path) => allowPathReason(path) !== null))
        findings.push({ field: 'files', code: 'invalid_path' })
    } else if (input.files !== undefined) findings.push({ field: 'files', code: 'not_allowed' })
  } else if (mode === 'advise') {
    text('reasoning', true)
    text('unsure', true)
    if (input.variant === undefined) findings.push({ field: 'variant', code: 'required' })
    else if (!(facts.offeredVariants ?? []).includes(input.variant))
      findings.push({ field: 'variant', code: 'not_offered' })
  } else {
    if (input.checked_against === undefined)
      findings.push({ field: 'checked_against', code: 'required' })
    else if (input.checked_against !== facts.checkedAgainst)
      findings.push({ field: 'checked_against', code: 'wrong_source' })
    text('produced', true)
    items('unfinished', input.unfinished)
    text('unsure', true)
  }
  return findings
}

/** What a review's checkout read, from its `help_checkout` event. */
export interface CheckoutRead {
  commit: string | null
  skipped: { path: string; skip: 'lockfile' | 'generated' }[]
}

/** The decision result as it is stored: only the fields of its mode, trimmed. */
export function decisionResultOf(
  mode: DecisionResultMode,
  input: DecisionResultInput,
  read: CheckoutRead = { commit: null, skipped: [] },
): HelpResult {
  const t = (value: string | undefined) => (value ?? '').trim()
  const blockerCount = (input.findings ?? []).filter(
    (item) => item.destination === 'blocker',
  ).length
  const derived = {
    verdict: blockerCount === 0 ? 'ready' : 'changes',
    blockers: blockerCount,
  } as const
  /** What every finding of the shared shape stores. */
  const shared = (item: NonNullable<DecisionResultInput['findings']>[number]) => ({
    destination: item.destination as 'blocker' | 'next_gate' | 'outside',
    evidence: t(item.evidence),
    ...(item.destination === 'outside'
      ? {
          title: t(item.title),
          ...(item.project === undefined ? {} : { project: t(item.project) }),
        }
      : {}),
  })
  if (mode === 'code_review')
    return {
      mode,
      ...derived,
      findings: (input.findings ?? []).map((item) => ({
        kind: item.kind as 'bug' | 'breaks' | 'duplicate' | 'fit' | 'test',
        where: item.line === undefined ? t(item.file) : `${t(item.file)}:${item.line}`,
        text: t(item.text),
        matters: t(item.matters),
        ...shared(item),
      })),
      next_step: input.next_step as
        'merge' | 'merge_and_file' | 'fix_by_hand' | 'rerun_keep' | 'rerun_again',
      reasoning: t(input.reasoning),
      unsure: t(input.unsure),
      commit: read.commit,
      skipped: read.skipped,
    }
  const where = (value: string | undefined) =>
    value === undefined || blank(value) ? {} : { where: value.trim() }
  if (mode === 'review' || mode === 'review_plan') {
    const stored = {
      ...derived,
      findings: (input.findings ?? []).map((item) => ({
        kind: item.kind as never,
        ...where(item.where),
        text: item.text.trim(),
        ...shared(item),
        ...(item.choices === undefined || item.recommended === undefined
          ? {}
          : {
              choices: item.choices.map((choice) => choice.trim().replace(/\s+/g, ' ')),
              recommended: item.recommended,
            }),
      })),
      unsure: t(input.unsure),
    }
    if (mode === 'review_plan') return { mode, ...stored }
    return {
      mode,
      ...stored,
      next_step: input.next_step as 'approve' | 'approve_with_note' | 'redraft',
      reasoning: t(input.reasoning),
    }
  }
  if (mode === 'restate')
    return {
      mode,
      changes: t(input.changes),
      requirements: t(input.requirements),
      left_out: t(input.left_out),
    }
  if (mode === 'recommend')
    return {
      mode,
      why_stopped: t(input.why_stopped),
      action: t(input.action),
      ...(input.action === 'allow_files' && input.files !== undefined
        ? { files: [...new Set(input.files.map((path) => path.trim()))] }
        : {}),
      reasoning: t(input.reasoning),
      unsure: t(input.unsure),
    }
  if (mode === 'advise')
    return {
      mode,
      variant: t(input.variant) as ProposalOutcome,
      reasoning: t(input.reasoning),
      unsure: t(input.unsure),
    }
  return {
    mode,
    checked_against: input.checked_against as 'approved_spec' | 'latest_spec' | 'description',
    produced: t(input.produced),
    unfinished: (input.unfinished ?? []).map((item) => ({
      ...where(item.where),
      text: item.text.trim(),
    })),
    unsure: t(input.unsure),
  }
}
