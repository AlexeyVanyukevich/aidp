import { MARKER, showsOnlyLoadFailure } from './load-failure.js'

export interface Stub {
  file: string
  name?: string
  kept: 'stubbed' | 'whole' | 'partial'
  /** The code taken out of a file kept in part; present exactly when `kept` is `partial`. */
  removed?: string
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
export const NO_CALL_CD = `${NO_CALL}: the saved command begins with a \`cd … &&\` the Bash call did not have; save the command exactly as the Bash call ran it`

const LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s&"']+)\s*&&/

/** A command without one leading `cd <path> &&`, trimmed. */
export function stripLeadingCd(command: string): string {
  const trimmed = command.trim()
  return trimmed.replace(LEADING_CD, '').trim()
}

/** NO_CALL, or NO_CALL_CD when the command's remainder after a leading `cd … &&` equals a call. */
function noCallRefusal(command: string, calls: readonly BashCall[]): string {
  const stripped = stripLeadingCd(command)
  return stripped !== command && calls.some((c) => c.command.trim() === stripped)
    ? NO_CALL_CD
    : NO_CALL
}
/** How much of a call's output the board keeps: the hook keeps the end, but Claude Code cuts a failing call's output to its start before the hook sees it. */
const KEPT =
  'the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed)'
const LONG_PROOF_FORM =
  'f=$(mktemp); <command> > "$f" 2>&1; s=$?; tail -c 8000 "$f"; rm -f "$f"; exit $s'

export const NOT_KEPT = `the command ran in this Build phase, but ${KEPT} does not contain the quoted failing line; a command that fails keeps only its start, so run a failing command with long output again as \`${LONG_PROOF_FORM}\` and save that whole line as the command`
export const BLANK_FAILING_LINE = 'the failing line is blank'
export const LOAD_ONLY =
  'the failing line shows only a load failure; a test is seen failing only once every file and name it imports has loaded, so stub the missing file or name, as your instructions say, and run the test again'
export const CODE_FRAME =
  'the failing line is a source line of a code frame, not the error message; quote the error line itself, for example the `GitError: …` or `AssertionError: …` line'

/** A numbered source line of a code frame, or the pointer line under one. */
const FRAME_NUMBERED = /^(?:&gt;|>|❯)?\s*\d+\s*[|│]/u
const FRAME_POINTER = /^[|│^\s]+$/u
const isCodeFrame = (line: string) => FRAME_NUMBERED.test(line) || FRAME_POINTER.test(line)

export const TYPEERROR_NOTICE =
  'the failing line is a `TypeError: … is not a function`; Verify is likely to read it as a missing name or method (a stub that lacks it, or a name the test imports that its file does not export) and so as no proof; stub the name or method and quote a failing line seen after the stub loads, unless the error is thrown by the code under test'
export const CANNOT_RUN_NOTICE =
  'Verify counts `cannot_run` as no proof; run the test against the base’s code, stubbing what is missing, before relying on it'

const isTypeErrorNotAFunction = (entry: FailingRun) => {
  const rest = stripAnsi(entry.failing_line).trim().replace(MARKER, '')
  return rest.startsWith('TypeError:') && rest.includes('is not a function')
}

/** One notice line per saved entry Verify is likely to count as no proof, in entry order. */
export function noticesOf(entries: readonly BuildEntry[]): string[] {
  return entries.flatMap((entry) => {
    if (isReason(entry))
      return entry.reason === 'cannot_run' ? [`- ${entry.name}: ${CANNOT_RUN_NOTICE}`] : []
    return isTypeErrorNotAFunction(entry) ? [`- ${entry.name}: ${TYPEERROR_NOTICE}`] : []
  })
}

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
  if (isCodeFrame(line)) return CODE_FRAME
  const command = entry.command.trim()
  const matching = calls.filter((c) => c.command.trim() === command)
  if (matching.length === 0) return noCallRefusal(command, calls)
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

export const NO_RECORDED_COMMIT =
  'the runner recorded no base commit for this Build phase: a base run is saved once the Build resumes or its next attempt starts'
export const BAD_COUNTS =
  'the counts do not add up: runs must be at least 1 and equal passed plus failed'
/** A tally line: the one form a base run's counts are quoted in. */
export const TALLY = /^runs (\d+) passed (\d+) failed (\d+)$/
export const NO_TALLY =
  'the quoted lines hold no tally: one of them must be exactly `runs <n> passed <n> failed <n>`, printed by the command'
export const tallyMismatch = (k: number, e: Pick<BaseRunEntry, 'runs' | 'passed' | 'failed'>) =>
  `quoted line ${k} is a tally that does not give the counts: it must read \`runs ${e.runs} passed ${e.passed} failed ${e.failed}\`, with ${e.runs}, ${e.passed} and ${e.failed} the entry's counts`
export const tallyNotWholeLine = (k: number) =>
  `the command ran in this Build phase, but ${KEPT} has no line that is exactly quoted line ${k}, a tally`

/** The first reason a base-run entry is refused for, or null. `recorded` is what the runner recorded as the Build's base. */
export function baseRunRefusal(
  entry: BaseRunEntry,
  calls: readonly BashCall[],
  criterionIds: readonly string[],
  recorded: readonly string[],
): string | null {
  if (!criterionIds.includes(entry.criterion)) return `the spec has no criterion ${entry.criterion}`
  if (entry.runs < 1 || entry.passed + entry.failed !== entry.runs) return BAD_COUNTS
  const wanted = entry.quoted_lines.map((line) => stripAnsi(line).trim())
  const blank = wanted.indexOf('')
  if (blank >= 0) return `quoted line ${blank + 1} is blank`
  const tallies = wanted.map((line) => TALLY.exec(line))
  if (tallies.every((t) => t === null)) return NO_TALLY
  const wrong = tallies.findIndex(
    (t) =>
      t !== null &&
      !(
        Number(t[1]) === entry.runs &&
        Number(t[2]) === entry.passed &&
        Number(t[3]) === entry.failed
      ),
  )
  if (wrong >= 0) return tallyMismatch(wrong + 1, entry)
  const command = entry.command.trim()
  const matching = calls.filter((c) => c.command.trim() === command)
  if (matching.length === 0) return noCallRefusal(command, calls)
  const outputs = matching.map((c) => stripAnsi(c.output))
  const outputLines = outputs.map((o) => new Set(o.split(/\r?\n/).map((l) => l.trim())))
  const missing = wanted.findIndex((line, i) =>
    tallies[i] === null
      ? !outputs.some((o) => o.includes(line))
      : !outputLines.some((set) => set.has(line)),
  )
  if (missing >= 0)
    return tallies[missing] === null
      ? `the command ran in this Build phase, but ${KEPT} does not contain quoted line ${missing + 1}`
      : tallyNotWholeLine(missing + 1)
  if (recorded.length === 0) return NO_RECORDED_COMMIT
  if (!recorded.some((commit) => commit.startsWith(entry.base_commit)))
    return `the base commit begins none of the commits the runner recorded for this Build phase: ${recorded.join(', ')}`
  return null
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
        (s) =>
          `  - ${s.kept}: ${cell(s.file)}${s.name === undefined ? '' : ` ${cell(s.name)}`}${s.removed === undefined ? '' : ` (removed: ${cell(s.removed)})`}`,
      )
      return [
        `- ${cell(t.name)}: ${t.way}, \`${cell(t.command)}\`, failed at "${cell(t.failing_line)}" (changed assertions: ${yes(t.changed_assertions)})`,
        ...stubs,
      ].join('\n')
    })
    .join('\n')
  return [lines, ...runs].filter((l) => l !== '').join('\n')
}
