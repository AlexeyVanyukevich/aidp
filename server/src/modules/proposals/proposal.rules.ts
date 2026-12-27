import type { ProposalKind } from '../../db/schema.js'
import type { ProposalOutcome } from '../../shared/vocabulary.js'

export const TITLE_LIMIT = 200
export const DESCRIPTION_LIMIT = 100_000
export const BEARING_LIMIT = 2_000
export const WORKAROUND_LIMIT = 10_000
export const PROPOSAL_CAP = 10

export const PROPOSAL_KINDS: readonly ProposalKind[] = ['finding', 'improvement']

export const LABELS = ['Where', 'Found', 'Problem', 'Impact'] as const
export const IMPROVEMENT_LABELS = ['Where', 'Found', 'Idea', 'Benefit'] as const

/** The labels a proposal of this kind carries. */
export const labelsOf = (kind: ProposalKind): readonly string[] =>
  kind === 'improvement' ? IMPROVEMENT_LABELS : LABELS

const formOf = (labels: readonly string[]): string =>
  labels.map((label) => `**${label}:** …`).join(', ')

export const LABEL_FORM = formOf(LABELS)

/** The title trimmed, or the reason it is refused. */
export function checkTitle(raw: string): { title: string } | { error: string } {
  const title = raw.trim()
  if (title.length === 0)
    return { error: `title is empty; it must be 1–${TITLE_LIMIT} characters.` }
  if (title.length > TITLE_LIMIT)
    return { error: `title is ${title.length} characters; the limit is ${TITLE_LIMIT}.` }
  return { title }
}

/** The labels a description lacks. A label stands at a line start, after one optional list marker. */
export function missingLabels(description: string, kind: ProposalKind = 'finding'): string[] {
  return labelsOf(kind).filter((label) => {
    const pattern = new RegExp(`(^|\\n)(?:[-*+] )?\\*\\*${label}(?::\\*\\*|\\*\\*:)`)
    return !pattern.test(description)
  })
}

export function labelsError(missing: string[], kind: ProposalKind = 'finding'): string {
  return `description_md lacks ${missing.join(', ')}. Write a ${kind} as ${formOf(labelsOf(kind))}, each at the start of a line.`
}

export const sameTitle = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase()

/** `Draft n` for a spec run, `Ideas run n` for an ideas run, `Run n` for a delivery run. */
export const runLabel = (kind: string, number: number): string =>
  kind === 'spec'
    ? `Draft ${number}`
    : kind === 'ideas'
      ? `Ideas run ${number}`
      : kind === 'mockup'
        ? `Mockup run ${number}`
        : `Run ${number}`

/**
 * The line a filed task ends with. For an ideas run `taskKey` is the project's key: an idea
 * comes from a request on a project, not from a task, and is never filed with a workaround.
 */
export function proposedByLine(input: {
  taskKey: string
  kind: string
  proposalKind: ProposalKind
  runNumber: number
  phase: string
  outcome: 'file' | 'workaround'
}): string {
  const lead = input.proposalKind === 'improvement' ? 'Improvement proposed by' : 'Proposed by'
  if (input.kind === 'ideas')
    return `${lead} an ideas request on ${input.taskKey}, ${runLabel(input.kind, input.runNumber)}; filed by the owner.`
  const head = `${lead} ${input.taskKey}, ${runLabel(input.kind, input.runNumber)}, ${input.phase}; filed by the owner`
  return input.outcome === 'workaround'
    ? `${head}, and ${input.taskKey} goes on with a workaround.`
    : `${head}.`
}

/** The filed task's description: the proposal's text, then the proposed-by line. */
export function filedDescription(description: string, line: string): string {
  return `${description.trimEnd()}\n\n${line}`
}

/** Characters the saved description will have, the proposed-by line included. */
export function descriptionLength(
  description: string,
  input: {
    taskKey: string
    kind: string
    proposalKind: ProposalKind
    runNumber: number
    phase: string
  },
): number {
  // The longest line that can be written is the bound, so a refused proposal can never overflow
  // later. An improvement is never related, so it is never filed with a workaround.
  const outcome = input.proposalKind === 'improvement' ? 'file' : 'workaround'
  return filedDescription(description, proposedByLine({ ...input, outcome })).length
}

/** The outcomes the owner may choose for an open proposal. `wait` is never offered yet. */
export function offeredVariants(input: {
  related: boolean
  hasWorkaround: boolean
  approval: 'open' | 'expired' | 'withdrawn' | 'answered' | null
}): ProposalOutcome[] {
  const live = input.approval === 'open' || input.approval === 'expired'
  if (input.related && live && input.hasWorkaround) return ['file', 'workaround', 'dismiss']
  return ['file', 'dismiss']
}

export const VARIANT_LABELS: Record<ProposalOutcome, string> = {
  file: 'File',
  workaround: 'Workaround and file',
  wait: 'Wait for it',
  dismiss: 'Dismiss',
}

export function resumeText(input: {
  outcome: 'file' | 'workaround' | 'dismiss'
  key: string | null
  title: string
  phase: string
  workaround: string | null
}): string {
  if (input.outcome === 'dismiss')
    return `The owner dismissed the proposal "${input.title}"; nothing was filed. Go on with the task unchanged.`
  if (input.outcome === 'file')
    return `The owner filed ${input.key}: ${input.title}. Go on with the task unchanged, and name ${input.key} in your summary.`
  return `The owner filed ${input.key}: ${input.title}, and chose your workaround. Carry it in the ${input.phase}, naming ${input.key}. The workaround: ${input.workaround ?? ''}`
}

export function proposedSummary(title: string): string {
  return `Proposed: ${title}`
}

export function settledSummary(
  outcome: ProposalOutcome,
  key: string | null,
  title: string,
): string {
  if (outcome === 'file') return `Filed ${key}: ${title}`
  if (outcome === 'workaround') return `Filed ${key} with the workaround: ${title}`
  return `Dismissed: ${title}`
}
