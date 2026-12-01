import { showsOnlyLoadFailure } from './load-failure.js'

export interface Stub {
  file: string
  name?: string
  kept: 'stubbed' | 'whole'
}

/** A test seen failing: the command that ran it, and the line of its output where it failed. */
export interface FailingRun {
  name: string
  command: string
  way: 'before_code' | 'against_base'
  failing_line: string
  stubs?: Stub[]
  changed_assertions?: boolean
}

/** A test that cannot fail on the base, with the reason it holds. */
export interface ReasonEntry {
  name: string
  reason: 'guards_base' | 'refactor' | 'cannot_run'
  why: string
  changed_assertions?: boolean
}

export type BuildEntry = FailingRun | ReasonEntry

export const isReason = (entry: BuildEntry): entry is ReasonEntry => 'reason' in entry

export const NO_CALL = 'no Bash call in this Build phase ran the command'
/** How much of a call's output the board keeps: the hook keeps the end, Claude Code cuts a failure's (AIDP-267). */
const KEPT =
  'the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed)'
export const NOT_KEPT = `the command ran in this Build phase, but ${KEPT} does not contain the quoted failing line`
export const BLANK_FAILING_LINE = 'the failing line is blank'
export const LOAD_ONLY =
  'the failing line shows only a load failure; a test is seen failing only once every file and name it imports has loaded, so stub the missing file or name, as your instructions say, and run the test again'

/** What a Bash call of the running phase left on the board: its command and its output's tail. */
export interface BashCall {
  command: string
  output: string
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
export const stripAnsi = (text: string) => text.replace(ANSI, '')

/** The first reason an entry is refused for, or null. A reason entry is not checked. */
export function refusalOf(entry: BuildEntry, calls: readonly BashCall[]): string | null {
  if (isReason(entry)) return null
  const line = stripAnsi(entry.failing_line).trim()
  // An empty line is in every output, so it would prove nothing.
  if (line === '') return BLANK_FAILING_LINE
  if (showsOnlyLoadFailure(entry.failing_line)) return LOAD_ONLY
  const command = entry.command.trim()
  const matching = calls.filter((c) => c.command.trim() === command)
  if (matching.length === 0) return NO_CALL
  if (!matching.some((c) => stripAnsi(c.output).includes(line))) return NOT_KEPT
  return null
}

/** A run on the base a criterion asks for: the command, the base commit, the counts and the quoted lines. */
export interface BaseRunEntry {
  criterion: string
  command: string
  base_commit: string
  runs: number
  passed: number
  failed: number
  quoted_lines: string[]
}

export const NO_BASE_COMMIT =
  'no git merge-base call in this Build phase printed a commit that begins with the base commit'
export const BAD_COUNTS =
  'the counts do not add up: runs must be at least 1 and equal passed plus failed'
export const COUNTS_NOT_QUOTED =
  'the quoted lines do not show the counts: runs, passed and failed must each appear in them as a number'

const MERGE_BASE = /\bgit\b.*\bmerge-base\b/
const FULL_HASH = /\b[0-9a-f]{40}\b/g

/** The first reason a base-run entry is refused for, or null. */
export function baseRunRefusal(
  entry: BaseRunEntry,
  calls: readonly BashCall[],
  criterionIds: readonly string[],
): string | null {
  if (!criterionIds.includes(entry.criterion)) return `the spec has no criterion ${entry.criterion}`
  if (entry.runs < 1 || entry.passed + entry.failed !== entry.runs) return BAD_COUNTS
  const wanted = entry.quoted_lines.map((line) => stripAnsi(line).trim())
  const blank = wanted.indexOf('')
  if (blank >= 0) return `quoted line ${blank + 1} is blank`
  // The counts are judged from the quoted lines, which the output backs, not from the fields.
  const shown = new Set(wanted.flatMap((line) => line.match(/\d+/g) ?? []))
  if (![entry.runs, entry.passed, entry.failed].every((n) => shown.has(String(n))))
    return COUNTS_NOT_QUOTED
  const command = entry.command.trim()
  const matching = calls.filter((c) => c.command.trim() === command)
  if (matching.length === 0) return NO_CALL
  const outputs = matching.map((c) => stripAnsi(c.output))
  const missing = wanted.findIndex((line) => !outputs.some((o) => o.includes(line)))
  if (missing >= 0)
    return `the command ran in this Build phase, but ${KEPT} does not contain quoted line ${missing + 1}`
  // The server does not know the base commit; the merge-base the builder printed stands for it.
  const printed = calls
    .filter((c) => MERGE_BASE.test(c.command))
    .flatMap((c) => stripAnsi(c.output).match(FULL_HASH) ?? [])
  return printed.some((hash) => hash.startsWith(entry.base_commit)) ? null : NO_BASE_COMMIT
}

/** The refusal text of a call: one line per refused test, then one per refused base run. */
export function refusalText(
  refused: { name: string; reason: string }[],
  refusedRuns: { criterion: string; reason: string }[] = [],
): string {
  return [
    'The build report was not saved:',
    ...refused.map((r) => `- ${r.name}: ${r.reason}`),
    ...refusedRuns.map((r) => `- base run ${r.criterion}: ${r.reason}`),
  ].join('\n')
}

const yes = (flag: boolean | undefined) => (flag === true ? 'yes' : 'no')
const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ')

/** The Markdown a saved report is shown as. */
export function renderBuildReport(
  tests: readonly BuildEntry[],
  baseRuns: readonly BaseRunEntry[] = [],
): string {
  const runs = baseRuns.map(
    (r) =>
      `- base run ${cell(r.criterion)}: \`${cell(r.command)}\` on ${r.base_commit}, ${r.runs} runs, ${r.passed} passed, ${r.failed} failed; lines: ${r.quoted_lines.map((l) => `"${cell(l)}"`).join(', ')}`,
  )
  const lines = tests
    .map((t) => {
      if (isReason(t))
        return `- ${cell(t.name)}: ${t.reason}, ${cell(t.why)} (changed assertions: ${yes(t.changed_assertions)})`
      const stubs = (t.stubs ?? []).map(
        (s) => `  - ${s.kept}: ${cell(s.file)}${s.name === undefined ? '' : ` ${cell(s.name)}`}`,
      )
      return [
        `- ${cell(t.name)}: ${t.way}, \`${cell(t.command)}\`, failed at "${cell(t.failing_line)}" (changed assertions: ${yes(t.changed_assertions)})`,
        ...stubs,
      ].join('\n')
    })
    .join('\n')
  return [lines, ...runs].filter((l) => l !== '').join('\n')
}
