import type { LintFinding, SpecView, TaskState } from '../types'

export function lintMessage(finding: LintFinding): string {
  switch (finding.code) {
    case 'no_requirements':
      return 'The spec has no requirements.'
    case 'requirement_without_id':
      return `This requirement needs an id like R3: “${finding.text}”.`
    case 'criterion_without_id':
      return `This criterion needs an id like AC3: “${finding.text}”.`
    case 'criterion_without_requirement':
      return `${finding.id} names no requirement.`
    case 'requirement_without_criterion':
      return `${finding.id} has no acceptance criterion.`
    case 'unknown_requirement':
      return `${finding.id} names ${finding.text}, which is not a requirement.`
    case 'duplicate_id':
      return `${finding.id} is used twice.`
    case 'unknown_marker':
      return `${finding.id} has “${finding.text}” in its parentheses, which is neither a requirement id nor owner.`
    case 'prose_in_list':
      return `Under ${finding.section} every line must be an item or indented under one: “${finding.text}”.`
    case 'no_project_commands':
      return 'The spec needs a ## Project commands section.'
    case 'commands_setup_missing':
      return 'Project commands needs one Setup item: “- Setup: `command`” or “- Setup: none”.'
    case 'commands_setup_repeated':
      return 'Project commands has more than one Setup item.'
    case 'commands_no_test':
      return 'Project commands needs at least one Test item: “- Test name (default): `command`”.'
    case 'commands_no_default':
      return 'Project commands needs one test command marked (default).'
    case 'commands_two_defaults':
      return 'Project commands marks more than one test command (default).'
    case 'commands_repeated_name':
      return `Project commands names “${finding.text}” twice.`
    case 'commands_long_name':
      return `A test command’s name is 1 to 40 characters: “${finding.text}”.`
    case 'commands_bad_command':
      return `A command is 1 to 500 characters and not blank: “${finding.text}”.`
    case 'commands_unknown_item':
      return `Project commands holds only Setup and Test items, each command in backticks: “${finding.text}”.`
    default:
      return finding.code
  }
}

/**
 * Where `save_spec` is allowed (spec §5, and Failed since AIDP-55); everywhere else the spec is
 * frozen or not yet due.
 */
export function editable(state: TaskState): boolean {
  return state === 'backlog' || state === 'spec_review' || state === 'failed'
}

/** A draft exists while the editor's text differs from its baseline. */
export function hasDraft(draft: string | undefined, baseline: string): boolean {
  return draft !== undefined && draft !== baseline
}

/** The heading over the formatted spec: the version shown, or the unsaved text. */
export function viewHeading(
  version: { version: number; status: string } | undefined,
  draft: boolean,
): string {
  if (version === undefined) return 'New spec · unsaved changes'
  return draft
    ? `Spec v${version.version} · unsaved changes`
    : `Spec v${version.version} · ${version.status}`
}

/** The buttons of the formatted view: which of them the state and the draft call for. */
export function viewButtons(
  state: TaskState,
  hasVersion: boolean,
  draft: boolean,
): { edit: boolean; writeSpec: boolean; draftSpec: boolean } {
  const open = editable(state)
  return {
    edit: open && (hasVersion || draft),
    writeSpec: state === 'backlog' && !hasVersion && !draft,
    draftSpec: state === 'backlog' && !hasVersion,
  }
}

export const DRAFT_LOCK = 'Save or discard your changes first.'
export const VERSION_LOCK = 'Save or discard your changes to choose another version.'
export const SAVE_HINT = 'Change the spec to save it as a new version.'

/** What the Spec tab offers in a state (slice 3 spec, §11). */
export function specControls(state: TaskState): {
  /** The description can be edited and saved. */
  describe: boolean
  /** Draft spec: the spec-writer drafts a first version. */
  draft: boolean
  /** Redraft: the latest version goes back with a note. */
  redraft: boolean
  /** The spec-writer is drafting; the editor waits. */
  drafting: boolean
} {
  return {
    describe: state === 'backlog' || state === 'spec_review',
    draft: state === 'backlog',
    redraft: state === 'spec_review',
    drafting: state === 'spec_draft',
  }
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * The PR tab's sentence naming the criteria and note points left to the owner, or undefined when
 * there are none.
 */
export function ownerSentence(ids: string[], noteCount = 0): string | undefined {
  if (ids.length === 0 && noteCount === 0) return undefined
  const notes = plural(noteCount, 'note point')
  if (ids.length === 0) return `${notes} ${noteCount === 1 ? 'is' : 'are'} yours to check.`
  const noun = plural(ids.length, 'criterion', 'criteria')
  const tail = noteCount === 0 ? '.' : `, and ${notes}.`
  return `${noun} ${ids.length === 1 ? 'is' : 'are'} yours to check: ${ids.join(', ')}${tail}`
}

export function lintSummary(lint: SpecView['lint']): string {
  return `The spec lints clean: ${plural(lint.requirements.length, 'requirement')}, ${plural(
    lint.criteria.length,
    'criterion',
    'criteria',
  )}.`
}

/** What the card's status region says once a version is saved. */
export function savedMessage(spec: Pick<SpecView, 'version' | 'lint'>): string {
  if (spec.lint.approvable) return `Saved v${spec.version}. It lints clean and can be approved.`
  const issues = spec.lint.findings.length + spec.lint.open_questions.length
  return `Saved v${spec.version}. It cannot be approved yet: ${plural(issues, 'thing')} to fix, listed under Lint.`
}

export const SPEC_TEMPLATE = `## Goal
One sentence: what changes for whom.

## Context
Links, related tasks, relevant files and modules.

## Requirements
1. R1 – testable statement

## Acceptance criteria
- AC1 (R1): Given … When … Then …

## Out of scope

## Constraints
Tech stack, performance, security, compatibility.

## Open questions
`
