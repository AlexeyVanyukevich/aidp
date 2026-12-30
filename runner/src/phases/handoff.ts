import type { PhaseName } from '../contract.js'
import { fenceMigration } from '../migration-content.js'
import type { BuildReportGroup } from '../build-reports.js'

export interface HandoffInput {
  taskKey: string
  title: string
  phase: PhaseName
  attempt: number
  /** The approved spec a delivery phase works to; the version a redraft starts from. */
  specVersion?: number
  specMd?: string
  /** What a spec run drafts from. */
  description?: string
  /** Spec phase: the owner's standing lessons for the project's specs, in order. */
  lessons?: string[]
  /** What the owner asked a redraft to change. */
  note?: string
  /** The owner's note on the earlier run, from a Re-run; apart from `note` (the redraft's, the verifier's). */
  rerunNote?: string | undefined
  /** Build and Verify of a continuing run: the owner's words on the pull request, from a send-back. */
  changesNote?: string | undefined
  /** Plan phase only: the owner's note for the planner, given when the spec was approved. */
  approvalNote?: string | undefined
  /** A run on a managed project (not the board's own): the project's base branch, for the `<managed_project>` element. */
  managedProject?: { baseBranch: string } | undefined
  /** A Start task's spec: the tree holds no code yet. */
  startProject?: boolean | undefined
  budgetUsd: number | null
  summaries: { phase: string; attempt: number; text: string; run?: number }[]
  plan?: string
  /** A planner starting again: the plans of earlier runs, newest first. Never a `<plan>`. */
  previousPlans?:
    | {
        run: number
        spec_version?: number | undefined
        accepted: boolean
        text: string
        /** The plan's revision within its run; absent when unknown. */
        revision?: number | undefined
        /** Shown only because an answer refers to it; written when a kept answer names it. */
        referenced?: boolean | undefined
      }[]
    | undefined
  /** Spec phase: the base branch and the commit the worktree reads. Build phase: the same, the commit being the merge-base of HEAD with the base. */
  base?: { branch: string; commit?: string }
  /** The owner's words at plan gates on this spec version, oldest first; Plan and Verify only. */
  planAnswers?:
    | {
        run: number
        spec_version?: number | undefined
        approved: boolean
        text: string
        /** The revision of the plan the answer was written against; Plan handoffs only. */
        revision?: number | null | undefined
      }[]
    | undefined
  /** Plan only: the owner's Build-time answers of earlier runs, oldest first. */
  buildAnswers?:
    | {
        run: number
        spec_version?: number | undefined
        kind: string
        decision: string
        request: string
        text: string
      }[]
    | undefined
  /** Spec phase of a run queued from Failed: the delivery run that failed, and why. */
  failedRun?: { run: number; reason: string } | null | undefined
  /** Build and Verify: the owner's note on the approved plan, given with Approve plan. */
  planNote?: string | null | undefined
  /** Build only: the migrations the owner approved, each with the text they reviewed. */
  approvedMigrations?: { path: string; content: string }[] | undefined
  verifyReport?: string
  /** Verify only: the test output text and the absolute path of the file that holds all of it. */
  testOutput?: { text: string; path: string }
  /** Verify only: the commit the test command was given as the last one that passed, when it was. */
  testsSince?: string
  /** Verify only: the diff and the absolute path of the file that holds all of it. */
  diff?: { text: string; path: string }
  /** Build and Verify: the entries each Build saved, by attempt. */
  buildReports?: (BuildReportGroup & { run?: number })[] | undefined
  /** The read-only checkouts of the projects this one links to. */
  linked?: LinkedElement[]
  /** Plan, Build and Verify: the spec's prototype, held in the file at `path`. */
  prototype?: { characters: number; path: string; states: string[]; kitGaps: string[] }
  /** A spec run of a task filed from a mockup: the chosen page, held in the file at `path`. */
  mockup?: {
    number: number
    kit: string
    approximates: boolean
    characters: number
    path: string
    states: string[]
    kitGaps: string[]
  }
}

/** A kept or stubbed file or name in a failing run's proof. */
export interface BuildStub {
  file: string
  name?: string
  kept: 'stubbed' | 'whole' | 'partial'
  /** The code taken out of a file kept in part. */
  removed?: string
}

/** A run on the base a criterion asks for, as the server saved it. */
export interface BaseRunEntry {
  criterion: string
  command: string
  base_commit: string
  runs: number
  passed: number
  failed: number
  quoted_lines: string[]
}

/** One entry of a saved build report: a failing run, or a reason a test cannot fail. */
export type BuildEntry =
  | {
      name: string
      command: string
      way: 'before_code' | 'against_base'
      failing_line: string
      stubs?: BuildStub[]
      changed_assertions?: boolean
    }
  | {
      name: string
      reason: 'guards_base' | 'refactor' | 'cannot_run'
      why: string
      changed_assertions?: boolean
    }

/** What a `<project>` element of `<linked_projects>` says about one linked checkout. */
interface LinkedElement {
  key: string
  name: string
  github_repo: string
  base_branch: string
  path: string
  note: string
}

export const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export const attr = (text: string) => escape(text).replaceAll('"', '&quot;')

/** The `<linked_projects>` element of a phase handoff and of a decision help, by key. */
export function linkedProjects(linked: readonly LinkedElement[]): string {
  return `<linked_projects>\n${[...linked]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(
      (p) =>
        `<project key="${attr(p.key)}" name="${attr(p.name)}" github_repo="${attr(p.github_repo)}" base_branch="${attr(p.base_branch)}" path="${attr(p.path)}">${escape(p.note)}</project>`,
    )
    .join('\n')}\n</linked_projects>`
}

function cut(label: string, text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[${label} cut: ${text.length - max} more characters]`
}

export const DIFF_MAX = 60_000
export const TEST_OUTPUT_MAX = 20_000
const OUTPUT_CUT_LINE = '[output cut to its end]'

/** What a diff longer than the bound loses: its length past the bound, and the line it resumes on. */
export function diffCutPoint(diff: string): { more: number; line: number } {
  const kept = diff.slice(0, DIFF_MAX)
  return { more: diff.length - DIFF_MAX, line: kept.split('\n').length }
}

/** The diff as the handoff shows it: the first 60,000 characters and a marker naming the rest. */
export function diffCut(diff: string, path: string): string {
  if (diff.length <= DIFF_MAX) return diff
  const kept = diff.slice(0, DIFF_MAX)
  const { more, line } = diffCutPoint(diff)
  return `${kept}${kept.endsWith('\n') ? '' : '\n'}[diff cut: ${more} more characters; the rest begins at line ${line} of ${path}]`
}

/** The test-output text split into its head (its first line, and the runner's cut line) and rest. */
export function splitTestOutput(text: string): { head: string; rest: string } {
  const first = text.indexOf('\n')
  if (first === -1) return { head: '', rest: text }
  let end = first + 1
  if (text.startsWith(`${OUTPUT_CUT_LINE}\n`, end)) end += OUTPUT_CUT_LINE.length + 1
  return { head: text.slice(0, end), rest: text.slice(end) }
}

/** How many characters of the rest the test-output cut leaves out; 0 when it cuts nothing. */
export function testOutputLeftOut(text: string): number {
  return Math.max(0, splitTestOutput(text).rest.length - TEST_OUTPUT_MAX)
}

/** The test output as the handoff shows it: its head and the last 20,000 characters of the rest. */
export function testOutputCut(text: string, path: string): string {
  const { head, rest } = splitTestOutput(text)
  if (rest.length <= TEST_OUTPUT_MAX) return text
  const left = rest.length - TEST_OUTPUT_MAX
  return `${head}[test output cut: ${left} earlier characters; all of them are in ${path}]\n${rest.slice(left)}`
}

const PLAN_ANSWERS_MAX = 20_000

const versionAttr = (version: number | undefined) =>
  version === undefined ? '' : ` spec_version="${version}"`

type PlanAnswerInput = NonNullable<HandoffInput['planAnswers']>[number]

/** The newest answers that fit whole in the bound; the first that does not fit ends the walk. */
function splitPlanAnswers(answers: PlanAnswerInput[]): {
  shown: PlanAnswerInput[]
  left: PlanAnswerInput[]
} {
  let total = 0
  let kept = answers.length
  for (let i = answers.length - 1; i >= 0; i--) {
    total += answers[i]?.text.length ?? 0
    if (total > PLAN_ANSWERS_MAX) {
      kept = i + 1
      break
    }
    kept = i
  }
  return { shown: answers.slice(kept), left: answers.slice(0, kept) }
}

const revisionAttr = (revision: number | null | undefined) =>
  revision === undefined || revision === null ? '' : ` revision="${revision}"`

function planAnswerTags(
  shown: PlanAnswerInput[],
  left: PlanAnswerInput[],
  own: number | undefined,
  withRevision: boolean,
): string[] {
  const tags = shown.map(
    (a) =>
      `<plan_answer run="${a.run}"${versionAttr(a.spec_version ?? own)}${withRevision ? revisionAttr(a.revision) : ''} approved="${a.approved ? 'yes' : 'no'}">\n${escape(a.text)}\n</plan_answer>`,
  )
  if (left.length > 0) {
    const runs = [...new Set(left.map((a) => a.run))].sort((a, b) => a - b)
    tags.push(`<plan_answers_left_out count="${left.length}" runs="${runs.join(',')}"/>`)
  }
  return tags
}

type BuildAnswerInput = NonNullable<HandoffInput['buildAnswers']>[number]

/** The newest Build answers whose trimmed request and text fit the bound; same walk as above. */
function buildAnswerTags(answers: BuildAnswerInput[], own: number | undefined): string[] {
  let total = 0
  let kept = answers.length
  for (let i = answers.length - 1; i >= 0; i--) {
    const a = answers[i]!
    total += a.request.trim().length + a.text.trim().length
    if (total > PLAN_ANSWERS_MAX) {
      kept = i + 1
      break
    }
    kept = i
  }
  const tags = answers.slice(kept).map((a) => {
    const text = a.text.trim()
    const body = text === '' ? a.request.trim() : `${a.request.trim()}\n\n${text}`
    return `<build_answer run="${a.run}"${versionAttr(a.spec_version ?? own)} kind="${attr(a.kind)}" decision="${attr(a.decision)}">\n${escape(body)}\n</build_answer>`
  })
  const left = answers.slice(0, kept)
  if (left.length > 0) {
    const runs = [...new Set(left.map((a) => a.run))].sort((a, b) => a - b)
    tags.push(`<build_answers_left_out count="${left.length}" runs="${runs.join(',')}"/>`)
  }
  return tags
}

const yesNo = (flag: boolean | undefined) => (flag === true ? 'yes' : 'no')

/** One `<test>` element of a saved build report. */
function testTag(entry: BuildEntry): string {
  const head = `<test name="${attr(entry.name)}"`
  const tail = `changed_assertions="${yesNo(entry.changed_assertions)}"`
  if ('reason' in entry)
    return `${head} reason="${attr(entry.reason)}" why="${attr(entry.why)}" ${tail}/>`
  const open = `${head} command="${attr(entry.command)}" way="${attr(entry.way)}" failing_line="${attr(entry.failing_line)}" ${tail}>`
  const stubs = (entry.stubs ?? []).map(
    (s) =>
      `<stub file="${attr(s.file)}"${s.name === undefined ? '' : ` name="${attr(s.name)}"`} kept="${attr(s.kept)}"${s.removed === undefined ? '' : ` removed="${attr(s.removed)}"`}/>`,
  )
  return stubs.length === 0 ? `${open}</test>` : `${open}\n${stubs.join('\n')}\n</test>`
}

/** One `<base_run>` element of a saved build report. */
function baseRunTag(run: BaseRunEntry): string {
  const open = `<base_run criterion="${attr(run.criterion)}" command="${attr(run.command)}" base_commit="${attr(run.base_commit)}" runs="${run.runs}" passed="${run.passed}" failed="${run.failed}">`
  return `${open}\n${run.quoted_lines.map((l) => `<line>${escape(l)}</line>`).join('\n')}\n</base_run>`
}

const RETURNS: Record<HandoffInput['phase'], string> = {
  spec: 'Call save_spec until the lint is clean, then reply with one paragraph.',
  plan: 'Call save_plan, then reply with one paragraph.',
  build:
    'Call save_build_report for every test the branch adds or changes, and every run on the base a criterion asks for, that no entry in <build_reports> proves, then reply with one paragraph.',
  verify: 'Call save_report with a verdict on every criterion, then reply with one paragraph.',
  title: 'Call suggest_title, then reply with one sentence.',
  rephrase: 'Call save_suggestion, then reply with one sentence.',
  help: 'Call save_help_result, then end your turn.',
  ideas: 'Call propose_task for each idea, then reply with one paragraph.',
  mockup: 'Call the save tool of your request, then reply with one sentence.',
}

/**
 * The pull request body of a run: its key, run and spec version, the tested section, the
 * Verify cuts and the latest Verify report. `createPr` and `pr edit` both take it from here.
 */
export function pullRequestBody(input: {
  /** A managed project's body names neither the key, the run nor the spec version. */
  managed?: boolean
  /** The branch carries a suffix because origin already held the usual name. */
  renamed?: boolean
  taskKey: string
  run: number
  specVersion: number
  tested: string
  cuts: string
  report: string
}): string {
  const head =
    input.managed === true
      ? ''
      : `${input.taskKey}, run ${input.run}, spec v${input.specVersion}.\n\n`
  const taken =
    input.renamed === true
      ? 'This branch has this name because the usual one was already taken on origin.\n\n'
      : ''
  return `${head}${taken}${input.tested}${input.cuts}## Verify report\n\n${input.report}\n`
}

/** The text of the `<managed_project>` element: what a run on a managed project keeps out of the repository. */
export const MANAGED_PROJECT_TEXT =
  'This project is managed by the board, and its repository must stay free of the board. ' +
  "Nothing in the repository's history may name this board, its task keys, its API or its projects, in code, comments, tests, documentation, rules, configuration files, commit messages or the pull request. " +
  'Add no file or setting that exists only because the board works on the project. ' +
  'Refer to other work by what it is, never by a board key. ' +
  'The spec and the plan stay on the board: no file under `docs/superpowers/` is written, changed or archived for them. ' +
  'This overrides a repository rule that says otherwise. ' +
  "The project's own documentation, such as `docs/architecture.md` and the README, is still kept current."

/** The platform design's handoff contract: the same tags for every phase. */
export function buildHandoff(input: HandoffInput): string {
  const parts = [
    `<task id="${attr(input.taskKey)}" phase="${input.phase}" attempt="${input.attempt}">${escape(input.title)}</task>`,
  ]
  if (input.phase === 'spec' && input.lessons !== undefined && input.lessons.length > 0)
    parts.push(
      `<lessons>\n${input.lessons.map((l) => `<lesson>${escape(l)}</lesson>`).join('\n')}\n</lessons>`,
    )
  if (input.description !== undefined)
    parts.push(`<description>\n${escape(input.description)}\n</description>`)
  if (input.specVersion !== undefined && input.specMd !== undefined)
    parts.push(`<spec version="${input.specVersion}">\n${escape(input.specMd)}\n</spec>`)
  if (
    (input.phase === 'plan' || input.phase === 'build' || input.phase === 'verify') &&
    input.approvalNote !== undefined
  )
    parts.push(`<approval_note>\n${escape(input.approvalNote)}\n</approval_note>`)
  if (input.phase !== 'spec' && input.prototype !== undefined && input.specVersion !== undefined) {
    const { characters, path, states, kitGaps } = input.prototype
    parts.push(
      `<prototype spec_version="${input.specVersion}" characters="${characters}" path="${attr(path)}">\n${[
        ...states.map((s) => `<state>${escape(s)}</state>`),
        ...kitGaps.map((g) => `<kit_gap>${escape(g)}</kit_gap>`),
      ].join('\n')}\n</prototype>`,
    )
  }
  if (input.phase === 'spec' && input.mockup !== undefined) {
    const { number, kit, approximates, characters, path, states, kitGaps } = input.mockup
    parts.push(
      `<mockup number="${number}" kit="${attr(kit)}" approximates="${approximates}" characters="${characters}" path="${attr(path)}">\n${[
        ...states.map((s) => `<state>${escape(s)}</state>`),
        ...kitGaps.map((g) => `<kit_gap>${escape(g)}</kit_gap>`),
      ].join('\n')}\n</mockup>`,
    )
  }
  if (input.phase === 'spec' && input.failedRun !== undefined && input.failedRun !== null)
    parts.push(
      `<failed_run run="${input.failedRun.run}">\n${escape(input.failedRun.reason)}\n</failed_run>`,
    )
  if (input.note !== undefined) parts.push(`<note>\n${escape(input.note)}\n</note>`)
  if (input.phase === 'spec' && input.startProject === true) parts.push('<start_project/>')
  if (input.rerunNote !== undefined)
    parts.push(`<rerun_note>\n${escape(input.rerunNote)}\n</rerun_note>`)
  if (input.changesNote !== undefined && (input.phase === 'build' || input.phase === 'verify'))
    parts.push(`<changes_note>\n${escape(input.changesNote)}\n</changes_note>`)
  if ((input.phase === 'spec' || input.phase === 'build') && input.base?.commit !== undefined)
    parts.push(`<base branch="${attr(input.base.branch)}" commit="${attr(input.base.commit)}"/>`)
  const summaries = input.summaries.filter((s) => s.phase !== 'help')
  if (summaries.length > 0) {
    parts.push(
      `<context>\n${summaries.map((s) => `<summary${s.run === undefined ? '' : ` run="${s.run}"`} phase="${s.phase}" attempt="${s.attempt}">${escape(s.text)}</summary>`).join('\n')}\n</context>`,
    )
  }
  const reports = (input.buildReports ?? []).filter((g) => g.tests.length + g.base_runs.length > 0)
  if ((input.phase === 'build' || input.phase === 'verify') && reports.length > 0)
    parts.push(
      `<build_reports>\n${reports
        .map(
          (g) =>
            `<build_report${g.run === undefined ? '' : ` run="${g.run}"`} attempt="${g.attempt}"${g.legacy === true ? ' legacy="yes"' : ''}>\n${[...g.tests.map(testTag), ...g.base_runs.map(baseRunTag)].join('\n')}\n</build_report>`,
        )
        .join('\n')}\n</build_reports>`,
    )
  const answerSplit =
    input.phase === 'plan' || input.phase === 'verify'
      ? splitPlanAnswers(input.planAnswers ?? [])
      : { shown: [], left: [] }
  const named = (p: {
    run: number
    spec_version?: number | undefined
    revision?: number | undefined
  }) =>
    p.revision !== undefined &&
    input.phase === 'plan' &&
    answerSplit.shown.some(
      (a) =>
        a.run === p.run &&
        (a.spec_version ?? input.specVersion) === (p.spec_version ?? input.specVersion) &&
        a.revision === p.revision,
    )
  const previous = input.previousPlans ?? []
  for (const plan of [
    ...previous.filter((p) => p.referenced !== true),
    ...previous.filter((p) => p.referenced === true && named(p)),
  ])
    parts.push(
      `<previous_plan run="${plan.run}"${versionAttr(plan.spec_version ?? input.specVersion)}${revisionAttr(input.phase === 'plan' ? plan.revision : undefined)} accepted="${plan.accepted ? 'yes' : 'no'}">\n${escape(cut('previous plan', plan.text, 20_000))}\n</previous_plan>`,
    )
  if (input.phase === 'plan' || input.phase === 'verify')
    parts.push(
      ...planAnswerTags(
        answerSplit.shown,
        answerSplit.left,
        input.specVersion,
        input.phase === 'plan',
      ),
    )
  if (input.phase === 'plan')
    parts.push(...buildAnswerTags(input.buildAnswers ?? [], input.specVersion))
  if (input.plan !== undefined) parts.push(`<plan>\n${escape(input.plan)}\n</plan>`)
  if (
    (input.phase === 'build' || input.phase === 'verify') &&
    input.planNote !== undefined &&
    input.planNote !== null
  )
    parts.push(`<plan_note>\n${escape(input.planNote)}\n</plan_note>`)
  if (input.phase === 'build')
    for (const entry of [...(input.approvedMigrations ?? [])].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    ))
      // The content is never escaped: its closing fence ends it, and a tag inside it is harmless.
      parts.push(
        `<approved_migration path="${attr(entry.path)}">\n${fenceMigration(entry.content)}\n</approved_migration>`,
      )
  if (input.verifyReport !== undefined)
    parts.push(`<verify_report>\n${escape(input.verifyReport)}\n</verify_report>`)
  if (input.testOutput !== undefined && input.testsSince !== undefined)
    parts.push(`<tests_since commit="${attr(input.testsSince)}"/>`)
  if (input.testOutput !== undefined)
    parts.push(
      `<test_output>\n${escape(testOutputCut(input.testOutput.text, input.testOutput.path))}\n</test_output>`,
    )
  if (input.diff !== undefined)
    parts.push(`<diff>\n${escape(diffCut(input.diff.text, input.diff.path))}\n</diff>`)
  const linked = input.linked ?? []
  if (linked.length > 0) parts.push(linkedProjects(linked))
  if (
    input.managedProject !== undefined &&
    (input.phase === 'spec' ||
      input.phase === 'plan' ||
      input.phase === 'build' ||
      input.phase === 'verify')
  )
    parts.push(
      `<managed_project base_branch="${attr(input.managedProject.baseBranch)}">${escape(MANAGED_PROJECT_TEXT)}</managed_project>`,
    )
  parts.push(
    linked.length > 0
      ? '<constraints>Work only inside this worktree. The linked checkouts may be read and never changed. Never push. Stop and say so in your reply if the spec cannot be met as written.</constraints>'
      : '<constraints>Work only inside this worktree. Never push. Stop and say so in your reply if the spec cannot be met as written.</constraints>',
  )
  if (input.budgetUsd !== null) parts.push(`<budget usd="${input.budgetUsd.toFixed(2)}"/>`)
  parts.push(`<return_format>${escape(RETURNS[input.phase])}</return_format>`)
  return parts.join('\n')
}
