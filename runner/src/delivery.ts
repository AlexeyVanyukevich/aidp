import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { PlanData, ReportData, Work } from './contract.js'
import type { RunnerConfig } from './config.js'
import { commandTimeoutMs } from './settings.js'
import { GitError, type Git } from './git.js'
import { boardRefusal } from './failure.js'
import { foldBuildReports } from './build-reports.js'
import { resumeMessage, unsavedProofs } from './unsaved-proofs.js'
import { isManagedProject } from './managed-project.js'
import {
  buildHandoff,
  DIFF_MAX,
  pullRequestBody,
  type BaseRunEntry,
  type BuildEntry,
  type HandoffInput,
} from './phases/handoff.js'
import { diffSections, type DiffSection } from './pr-diff.js'
import { cutLines } from './verify-cuts.js'
import {
  formatViolations,
  gateBlockOutput,
  newlyChanged,
  readApprovedCopies,
  violationsOf,
} from './files-gate.js'
import {
  BASE_CONFLICT_REPORT,
  GATE_HEAD,
  TESTS_PASSED,
  GATE_REPORT,
  TEST_COMMAND_REPORT,
  type ApprovedMigration,
  clearMark,
  clearPendingAnswer,
  clearUntested,
  isApprovedList,
  prepareRunDir,
  prepareContainerRunDir,
  readAllowed,
  readApproved,
  readExcluded,
  readFailedCommand,
  readUndone,
  writeFailedCommand,
  clearUndone,
  growIgnored,
  readIgnored,
  writeIgnored,
  markResumedForProofs,
  readMark,
  readPendingAnswer,
  resumedForProofs,
  readUntested,
  writeAllowedFiles,
  writeApprovedMigrations,
  writeBaseBranch,
  writeExcluded,
  writeMark,
  writePendingAnswer,
  writeUntested,
} from './phases/run-dir.js'
import {
  End,
  INTERRUPTED,
  Release,
  runPaths,
  runSteps,
  type Outcome,
  type RunDeps,
} from './run-steps.js'
import { ApiError } from './api.js'
import { childEnv } from './child-env.js'
import { missingProgram, type CheckTestCommand } from './command-check.js'
import { DEFAULT_IMAGE } from './container/image.js'
import {
  REMINDER_TEXT,
  stoppedBuildBlock,
  unchangedBuildReason,
  verifyFailedReason,
} from './failure-reason.js'

/** What a Build's `stop_build` call saved. */
interface StopData {
  check: string
  result: string
  why: string
}
import { linkedForHandoff, removeLinked } from './linked.js'
import { newEvent } from './sink.js'
import { removeCheckout, type LogContext } from './worktree-log.js'
import {
  classifyTestRun,
  commandFacts,
  failedBlockOutput,
  fixInstruction,
  notPassedBlockOutput,
  missingPrerequisite,
  prerequisiteBlockOutput,
  refusalInTestOutput,
  testCommandReport,
  testCommandReportFallback,
  unchangedBlockOutput,
  type runTestCommand,
  type TestRun,
} from './test-command.js'

export { INTERRUPTED, type Outcome, type Phases } from './run-steps.js'

export interface DeliveryDeps extends RunDeps {
  runTests: typeof runTestCommand
  checkCommand: CheckTestCommand
}

const MAX_ATTEMPTS = 3
const CHANGE_COMMAND =
  "Change this task's test command on its card, or the project's in Settings, then Resume. Resume takes the task's chosen command, else the project's default, and checks it again."

/** Why a continuing run blocks on a runner without the GitHub CLI, and the two ways on. */
const NO_GH =
  'this runner has no GitHub token and no gh, and a continuing run needs one to check its pull request: give git a github.com credential or set BOARD_GITHUB_TOKEN, or install gh, then Resume; or Cancel, which returns the card to Review'
/** Only a failed Verify on attempt 3 may start attempt 4, and only after a Build the runner started. */
const RUNNER_CAUSES: readonly string[] = [
  'test_command',
  'files_gate',
  'base_conflict',
  'no_commit',
]
/** A checkpoint's failing report when the build made no commit: there is no report to name. */
const NO_COMMIT = 'no_commit'
const NO_COMMIT_TEXT = 'The build made no commit, so there was nothing to verify. Commit your work.'
/** A checkpoint's failing report when the files gate refused the build: its text is in the run directory. */
const FILES_GATE = 'files_gate'
const FILES_GATE_TEXT =
  "The build changed files the run does not allow. Check that you changed only the plan's files, undo the rest, and commit."
/** A checkpoint's failing report when the branch did not rebase onto the base: its text is in the run directory. */
const BASE_CONFLICT = 'base_conflict'
const BASE_CONFLICT_TEXT =
  'The branch conflicts with the base branch. Run `git rebase origin/<base>`, resolve each conflicting path, `git add` it and `git rebase --continue` until the rebase is done.'
/** A checkpoint's failing report when the test command failed: its text is in the run directory. */
const TEST_COMMAND = 'test_command'
/** Leaves a Verify handoff that ran the test command and found it did not pass. */
class TestsNotPassed extends Error {
  constructor(readonly result: Judged) {
    super('the test command did not pass')
  }
}
const NOTE_PATHS = 100
const PR_UNTESTED = 20
const PLAN_QUESTION =
  'The planner is not confident in this plan. Approve it, or say what to change.'

/** A Start task's tests stage ended on its setup command, which the next Build is told about. */
const SETUP_FAILED_FILE = 'setup-failed'
/** A Start task's worktree was made again, and has run no setup or test command since. */
const TESTS_OWED_FILE = 'tests-owed'

/** What the tests stage came to: the test command's result, or that of the setup that failed. */
type Judged = TestRun & { setupFailed?: true }

/** A text the test command's result makes, naming the setup command when it was the one. */
const namingSetup = (text: string, setup: boolean) =>
  setup ? text.replace('test command', 'setup command') : text

const VERIFY_DIFF_FILE = 'verify.diff'
const TEST_OUTPUT_FILE = 'test-output.txt'
const PROTOTYPE_FILE = 'prototype.html'
const VERIFY_CUTS_FILE = 'verify-cuts.md'
/** A continuing run's start head: the remote branch's commit its worktree began on. */
const START_HEAD_FILE = 'start-head'
/** The commit of `origin/<base>` as the Build's last process began on it. */
const BUILD_ORIGIN_FILE = 'build-origin.txt'

/**
 * Carries a delivery run out from where it stands (slice 2 spec, §6): from the start, or from a
 * checkpoint with the owner's answer or a nudge. Each stage sends a checkpoint as it begins and
 * after each process, so a runner that dies leaves the next one where to start.
 */
export async function carryOut(
  work: Extract<Work, { kind: 'start' | 'resume' }>,
  deps: DeliveryDeps,
): Promise<Outcome> {
  const { run } = work
  const { project, task } = run
  /** A send-back: this run continues a reviewed run on its branch and pull request. */
  const continuing = run.continues ?? null
  const branch = continuing?.branch ?? `board/${task.key}-r${run.number}`
  /**
   * The name the branch has on origin: the local name, unless origin held it already. Never
   * changed for a continuing run, whose branch is the pull request's.
   */
  let remote = continuing === null ? (run.remote_branch ?? branch) : branch
  const where = { repo: project.repo_path, branch: remote }
  /** Saves a new remote name on the board and keeps it for the rest of the run. */
  const nameRemote = async (name: string) => {
    remote = name
    where.branch = name
    await steps.runnerEvent({
      tool: 'branch_named',
      target: `${name}: ${branch} is taken on origin`,
      status: 'ok',
      payload: {
        remote: name,
        default: branch,
        reason: `origin already has a branch named ${branch}, so the work is pushed to ${name}`,
      },
    })
  }
  const { worktree, runDir } = runPaths(deps.config.home, run.id)
  const steps = runSteps(work, deps, { worktree, runDir, budgetUsd: task.budget_usd })
  const { state } = steps
  /** A delivery run always carries its approved spec; one without it cannot go on. */
  const specOf = () => {
    if (run.spec === null)
      throw new End('failed', 'the run has no approved spec', { cause: 'phase_failed' })
    return run.spec
  }
  /** A Start task's setup runs only before its test command: its tree holds no code until Build. */
  const startRun = run.start === true
  const earlySetup = startRun ? null : project.setup_command
  /** A Start task's setup command, run by the tests stage; null for any other run. */
  const lateSetup = startRun ? project.setup_command : null
  /** A plan a Re-run copied into this run: no planner starts, and Build works from it. */
  const kept = run.kept_plan ?? null
  let testOutput: string | undefined
  /** The commit the run that made `testOutput` was given, or null. */
  let testsSince: string | null = null

  const getRun = async () => await deps.api.getRun(run.id)
  const artifact = async (kind: 'plan' | 'verify_report', by: { phaseId?: string; id?: string }) =>
    (await getRun()).artifacts
      .filter((a) => a.kind === kind)
      .filter((a) => by.id === undefined || a.id === by.id)
      .filter((a) => by.phaseId === undefined || a.phase_id === by.phaseId)
      .at(-1)

  /** The runs whose work is on the branch, earliest first; none for any other run. */
  const earlierRuns = () => [...(continuing?.chain ?? [])].reverse()

  const summaries = async (): Promise<HandoffInput['summaries']> => {
    const earlier: HandoffInput['summaries'] = []
    for (const { id, number } of earlierRuns())
      earlier.push(
        ...(await deps.api.getRun(id)).phases
          .filter((p) => p.name === 'build' && p.status === 'succeeded' && p.summary_md !== null)
          .map((p) => ({
            phase: p.name,
            attempt: p.attempt,
            text: p.summary_md ?? '',
            run: number,
          })),
      )
    return [
      ...earlier,
      ...(await getRun()).phases
        .filter((p) => p.name !== 'help' && p.status === 'succeeded' && p.summary_md !== null)
        .map((p) => ({ phase: p.name, attempt: p.attempt, text: p.summary_md ?? '' })),
    ]
  }

  /** The entries each Build saved, folded by attempt; the Build and Verify handoffs carry them. */
  const buildReports = async () => {
    const foldedOf = (view: Awaited<ReturnType<typeof getRun>>) => {
      const attempts = new Map(view.phases.map((p) => [p.id, p.attempt]))
      return foldBuildReports(
        view.artifacts.flatMap((a) => {
          const attempt = a.phase_id === null ? undefined : attempts.get(a.phase_id)
          const data = a.data as { tests?: BuildEntry[]; base_runs?: BaseRunEntry[] } | null
          const tests = data?.tests
          // A report saved before base runs existed has no base_runs: the fold marks it legacy.
          const runs = data?.base_runs
          return a.kind === 'build_report' && a.phase_id !== null && attempt !== undefined && tests
            ? [
                {
                  phaseId: a.phase_id,
                  attempt,
                  tests,
                  ...(runs === undefined ? {} : { base_runs: runs }),
                },
              ]
            : []
        }),
      )
    }
    const earlier: (ReturnType<typeof foldedOf>[number] & { run?: number })[] = []
    // An earlier run's base runs may answer another spec version's criteria, on another base:
    // only this run's count, so its own Builds make them again.
    for (const { id, number } of earlierRuns())
      earlier.push(
        ...foldedOf(await deps.api.getRun(id)).map(({ attempt, tests }) => ({
          attempt,
          tests,
          base_runs: [],
          run: number,
        })),
      )
    return [...earlier, ...foldedOf(await getRun())]
  }

  const uncommitted = async () =>
    (await deps.git.changedPaths(worktree, project.base_branch)).uncommitted

  /** Whether a Build that saved a stop made no commit and left no edit outside the excluded paths. */
  const stopStands = async () => {
    const gateHead = join(runDir, GATE_HEAD)
    let made: boolean
    if (existsSync(gateHead))
      made = (await deps.git.head(worktree)) !== readFileSync(gateHead, 'utf8').trim()
    else {
      await deps.git.fetchBase(project.repo_path, project.base_branch)
      made =
        continuing === null
          ? (await deps.git.newCommits(worktree, project.base_branch)) > 0
          : (await deps.git.head(worktree)) !== startHead()
    }
    if (made) return false
    const left = new Set(readExcluded(runDir))
    return (await uncommitted()).every((path) => left.has(path))
  }

  /** What a command wrote is the runner's doing, not the builder's. */
  const excludeMade = async (before: string[]) => {
    const made = newlyChanged(before, await uncommitted())
    writeExcluded(runDir, [...new Set([...readExcluded(runDir), ...made])], worktree)
  }

  /** A setup that failed left files behind: they are the runner's, so the gate must not blame the builder. */
  const excludeLeft = async () => writeExcluded(runDir, await uncommitted(), worktree)

  const tests = async (): Promise<Judged> => {
    // The test command judges only committed work: the builder's leftovers go first.
    await steps.undoUncommitted(project.base_branch, 'builders')
    rmSync(join(runDir, SETUP_FAILED_FILE), { force: true })
    if (lateSetup !== null) {
      const clean = await uncommitted()
      const setup = await steps.execSetup(lateSetup)
      await excludeMade(clean)
      if (setup.exitCode !== 0) {
        writeFileSync(join(runDir, SETUP_FAILED_FILE), '')
        return { ...setup, setupFailed: true }
      }
    }
    // What the test command itself writes is the runner's doing, not the builder's.
    const before = await uncommitted()
    const ignoredBefore =
      readIgnored(runDir) === null ? null : await deps.git.ignoredPaths(worktree)
    const passedFile = join(runDir, TESTS_PASSED)
    const passedAt = existsSync(passedFile) ? readFileSync(passedFile, 'utf8').trim() : ''
    const head = await deps.git.head(worktree)
    const result = await deps.runTests(project.test_command, worktree, {
      timeoutMs: commandTimeoutMs(project),
      ...(passedAt === '' ? {} : { env: { BOARD_TESTS_PASSED_AT: passedAt } }),
      ...(deps.shutdown === undefined ? {} : { signal: deps.shutdown }),
      ...(deps.box === undefined ? {} : { box: deps.box }),
    })
    if (classifyTestRun(result) === 'passed') writeFileSync(passedFile, head)
    if (ignoredBefore !== null)
      growIgnored(runDir, newlyChanged(ignoredBefore, await deps.git.ignoredPaths(worktree)))
    await excludeMade(before)
    // Owed until both commands have run: a daemon stop during either leaves the next Resume to.
    if (deps.shutdown?.aborted !== true) rmSync(join(runDir, TESTS_OWED_FILE), { force: true })
    const text = `exit code: ${result.timedOut ? 'killed after timeout' : String(result.exitCode)}\n${result.truncated ? '[output cut to its end]\n' : ''}${result.output}`
    await deps.sink.send([
      newEvent(
        { runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' },
        {
          tool: 'test_command',
          target: project.test_command,
          status: result.exitCode === 0 ? 'ok' : 'error',
          duration_ms: result.durationMs,
          payload: {
            exit_code: result.exitCode,
            timed_out: result.timedOut,
            truncated: result.truncated,
            slept_ms: result.sleptMs,
            passed_at: passedAt === '' ? null : passedAt,
            output_tail: result.output.slice(-4_096),
            output: text,
          },
        },
      ),
    ])
    testOutput = text
    testsSince = passedAt === '' ? null : passedAt
    writeFileSync(join(runDir, TEST_OUTPUT_FILE), text)
    return result
  }

  /** The command the last tests stage ended on: the setup command when that is what failed. */
  const failedCommand = () =>
    lateSetup !== null && existsSync(join(runDir, SETUP_FAILED_FILE))
      ? { command: lateSetup, setup: true }
      : { command: project.test_command, setup: false }

  const fix = (command: string) => fixInstruction({ worktree, command, base: project.base_branch })

  /** The record of a test command that did not pass, in the round that ran it. */
  const testCommandFailure = (command: string, result: Judged) => ({
    cause: 'test_command' as const,
    reason: `the test command failed on attempt ${state.attempt}: ${command}`,
    stage: 'tests' as const,
    phase: 'build' as const,
    attempt: state.attempt,
    detail: { command, output_tail: result.output.slice(-4_096) },
  })

  /**
   * Acts on a run of the test command: true when it passed. A failure on attempt 1 or 2 writes
   * the report and sends the run back to Build; the rest block the run at the tests stage.
   */
  const actOnTests = async (result: Judged): Promise<boolean> => {
    const verdict = classifyTestRun(result)
    if (verdict === 'passed') return true
    state.stage = 'tests'
    const { command, setup } = failedCommand()
    const facts = commandFacts(result, commandTimeoutMs(project))
    writeFailedCommand(runDir, facts)
    // Claude Code's own refusal in the output is no failure of the code: no report, no Build.
    const refusal = verdict === 'failed' ? refusalInTestOutput(result.output) : null
    if (refusal !== null) return steps.blockRefused(refusal, 'tests', result.sleptMs)
    // A machine that lacks Docker or Chromium is no failure of the code: no report, no Build.
    const lacking = verdict === 'failed' ? missingPrerequisite(result.output) : null
    if (lacking !== null)
      return steps.block('cannot_run', {
        missing: 'prerequisite',
        command,
        message: lacking,
        slept_ms: result.sleptMs,
        output: namingSetup(prerequisiteBlockOutput(result.output), setup),
      })
    if (verdict === 'failed' && state.attempt < MAX_ATTEMPTS) {
      writeFileSync(
        join(runDir, TEST_COMMAND_REPORT),
        namingSetup(testCommandReport(command, result), setup),
      )
      await steps.runFailure(testCommandFailure(command, result))
      nextAttempt(TEST_COMMAND)
      return false
    }
    await steps.runFailure(testCommandFailure(command, result))
    const output = namingSetup(
      verdict === 'failed'
        ? failedBlockOutput(result, fix(command), state.attempt)
        : notPassedBlockOutput(result, fix(command)),
      setup,
    )
    return steps.block('step_failed', { command, output, ...facts })
  }

  const testCommandText = () => {
    const file = join(runDir, TEST_COMMAND_REPORT)
    if (existsSync(file)) return readFileSync(file, 'utf8')
    const { command, setup } = failedCommand()
    return namingSetup(testCommandReportFallback(command), setup)
  }

  const handoffFor = (name: 'plan' | 'build' | 'verify') => async (): Promise<string> => {
    // A kept plan sends the note to Build and Verify; planning again sends it to the planner only.
    const ownNote = run.note === null || run.note === undefined || run.note.trim() === ''
    const rerunNote =
      ownNote || continuing !== null
        ? undefined
        : (kept === null) === (name === 'plan')
          ? (run.note ?? undefined)
          : undefined
    // A send-back's note goes to Build and Verify, apart from a Re-run's.
    const changesNote =
      continuing !== null && !ownNote && name !== 'plan' ? (run.note ?? undefined) : undefined
    const approvalNote = specOf().approval_note
    const page = specOf().prototype ?? null
    if (page !== null) writeFileSync(join(runDir, PROTOTYPE_FILE), page.html)
    const managed = isManagedProject(project.key, deps.config.boardProjectKey)
    const common = {
      ...(rerunNote === undefined ? {} : { rerunNote }),
      ...(changesNote === undefined ? {} : { changesNote }),
      taskKey: task.key,
      title: task.title,
      specVersion: specOf().version,
      specMd: specOf().body_md,
      budgetUsd: task.budget_usd,
      ...(approvalNote === null || approvalNote === undefined ? {} : { approvalNote }),
      ...(page === null
        ? {}
        : {
            prototype: {
              characters: page.html.length,
              path: resolve(runDir, PROTOTYPE_FILE),
              states: page.states,
              kitGaps: page.kit_gaps,
            },
          }),
      ...(name === 'plan' || run.plan_note === undefined || run.plan_note === null
        ? {}
        : { planNote: run.plan_note }),
      phase: name,
      attempt: state.attempt,
      summaries: await summaries(),
      buildReports: await buildReports(),
      linked: linkedForHandoff(runDir),
      ...(managed ? { managedProject: { baseBranch: project.base_branch } } : {}),
    }
    if (name === 'plan')
      return buildHandoff({
        ...common,
        previousPlans: (run.previous_plans ?? []).map((p) => ({
          run: p.run,
          spec_version: p.spec_version,
          accepted: p.accepted,
          text: p.body_md,
          revision: p.revision,
          referenced: p.referenced,
        })),
        // The planner's resume message already carries the run's own answers.
        planAnswers: (run.plan_answers ?? []).filter((a) => a.run !== run.number),
        buildAnswers: (run.build_answers ?? []).filter((a) => a.run !== run.number),
      })
    const plan = state.planId === null ? undefined : await artifact('plan', { id: state.planId })
    if (plan === undefined)
      throw new End('failed', 'the run has no plan to work from', {
        cause: 'phase_failed',
        phase: name,
        attempt: state.attempt,
      })
    if (name === 'build') {
      const failing =
        state.failingId === null
          ? undefined
          : state.failingId === NO_COMMIT
            ? NO_COMMIT_TEXT
            : state.failingId === FILES_GATE
              ? gateReport()
              : state.failingId === BASE_CONFLICT
                ? conflictReport()
                : state.failingId === TEST_COMMAND
                  ? testCommandText()
                  : (await artifact('verify_report', { id: state.failingId }))?.body_md
      const undone = readUndone(runDir)
      const report =
        failing === undefined || state.failingId === NO_COMMIT || undone.length === 0
          ? failing
          : `${failing}\n\nThe runner undid these paths the build left uncommitted:\n${undone.join('\n')}\nOnly committed work is tested, shown in the diff and pushed.`
      const reminded =
        report !== undefined && state.failingId !== null && RUNNER_CAUSES.includes(state.failingId)
          ? `${report}\n\n${REMINDER_TEXT}`
          : report
      return buildHandoff({
        ...common,
        plan: plan.body_md,
        base: {
          branch: project.base_branch,
          commit: await deps.git.mergeBase(worktree, project.base_branch),
        },
        approvedMigrations: readApproved(runDir),
        ...(reminded === undefined ? {} : { verifyReport: reminded }),
      })
    }
    // A Verify started afresh after a resume has no test output yet: the tests run again.
    if (testOutput === undefined) await testsBeforeVerify()
    const moved = await verifyNote()
    const undone = readUndone(runDir)
    const undoneNote =
      undone.length === 0
        ? undefined
        : `Before the test command ran, the runner undid these paths the build left uncommitted:\n${undone.join('\n')}\nOnly committed work is tested, shown in the diff and pushed.`
    const note = [moved, undoneNote].filter((n) => n !== undefined).join('\n\n')
    const diff = await deps.git.diff(worktree, project.base_branch)
    const output = testOutput ?? ''
    writeFileSync(join(runDir, VERIFY_DIFF_FILE), diff)
    let sections: DiffSection[] | null = null
    if (diff.length > DIFF_MAX) {
      try {
        sections = diffSections(diff, await deps.git.diffPaths(worktree, project.base_branch))
      } catch {
        sections = null
      }
    }
    const cuts = cutLines(diff, sections, output)
    if (cuts === '') rmSync(join(runDir, VERIFY_CUTS_FILE), { force: true })
    else writeFileSync(join(runDir, VERIFY_CUTS_FILE), cuts)
    return buildHandoff({
      ...common,
      ...(note === '' ? {} : { note }),
      plan: plan.body_md,
      testOutput: { text: output, path: resolve(runDir, TEST_OUTPUT_FILE) },
      ...(testsSince === null ? {} : { testsSince }),
      diff: { text: diff, path: resolve(runDir, VERIFY_DIFF_FILE) },
      // Verify relies only on the answers given on the version it checks.
      planAnswers: (run.plan_answers ?? [])
        .filter((a) => a.spec_version === undefined || a.spec_version === run.spec_version)
        .map(({ revision: _revision, ...a }) => a),
    })
  }

  /** Runs the tests for a Verify; one that did not pass leaves through `TestsNotPassed`. */
  const testsBeforeVerify = async () => {
    const result = await tests()
    // A command the daemon's stop ended, or that ended while it stopped, is never judged.
    await steps.stopIfShuttingDown()
    if (classifyTestRun(result) === 'passed') return
    // The verifier does not start: its phase is dropped, or ended when the board knows it.
    state.stage = 'tests'
    const recorded =
      work.kind === 'resume' &&
      state.phase !== null &&
      work.checkpoint.phase_id === state.phase.phaseId
    if (recorded) await steps.endPhase(false)
    else state.phase = null
    throw new TestsNotPassed(result)
  }

  const conflictReport = () => {
    const file = join(runDir, BASE_CONFLICT_REPORT)
    return existsSync(file)
      ? readFileSync(file, 'utf8')
      : BASE_CONFLICT_TEXT.replaceAll('<base>', project.base_branch)
  }

  /**
   * The verifier's note when the base moved since Build began, or since the last Verify. Reading
   * it moves the reference: the next Verify is told only what is new.
   */
  const verifyNote = async (): Promise<string | undefined> => {
    const tested = readMark(runDir, 'tested')
    const last = readMark(runDir, 'verify')
    const reference = last ?? readMark(runDir, 'build')
    if (tested === null || reference === null) return undefined
    writeMark(runDir, 'verify', tested)
    if (tested === reference) return undefined
    const paths = await deps.git.changedBetween(worktree, reference, tested)
    const commits = await deps.git.commitCount(worktree, reference, tested)
    const listed = paths.slice(0, NOTE_PATHS)
    const more = paths.length - listed.length
    return [
      `The base branch moved since ${last === null ? 'Build began' : 'the last Verify'}. It was at ${reference}; the branch is now tested on ${tested}, ${commits} commits later.`,
      'Paths changed between them:',
      ...listed,
      ...(more > 0 ? [`and ${more} more`] : []),
      'Check that the change still meets the spec with these changes to the base in place.',
    ].join('\n')
  }

  /**
   * The branch the worktree is on when it is not the run's branch, with no rebase of the run's
   * branch in progress; null otherwise. A failure of `currentBranch` is the caller's.
   */
  const offBranch = async (): Promise<string | null> => {
    const now = await deps.git.currentBranch(worktree)
    if (now === branch) return null
    return (await deps.git.rebaseInProgress(worktree, branch)) === null ? now : null
  }

  /** Blocks the run: the worktree is off the run's branch, and the owner points the branch at HEAD. */
  const blockOffBranch = (now: string): Promise<never> =>
    steps.block('step_failed', {
      command: 'git checkout',
      output: `The worktree ${worktree} is ${now === 'HEAD' ? 'on a detached HEAD (HEAD is detached)' : `on the branch ${now}`}, not on the run's branch ${branch}. HEAD's commits are the ones the tests and Verify judged. Run \`git checkout -B ${branch}\` in the worktree to point ${branch} at HEAD and check it out, then Resume.`,
    })

  /**
   * A rebase onto the base that did not go through, found at the start of the tests stage or made
   * by the runner: the branch is put back as it was, the worktree and the setup record are reset,
   * and the next Build is told which paths conflict. On the last attempt the run is blocked.
   */
  const baseConflict = async (onto: string, paths: string[], aborted: boolean): Promise<void> => {
    const base = project.base_branch
    if (!aborted) await deps.git.rebaseAbort(worktree)
    await steps.runnerEvent({
      tool: 'base_rebase',
      target: `${paths.length} paths conflict with the base`,
      status: 'error',
      payload: { to: onto, conflicts: paths },
    })
    await steps.undoUncommitted(base)
    writeExcluded(runDir, [], worktree)
    clearMark(runDir, 'setup')
    const command = `git rebase origin/${base}`
    const report = [
      `The branch conflicts with ${base}. The rebase was onto ${onto}; these paths conflict:`,
      '',
      ...paths.map((p) => `- ${p}`),
      '',
      `Run \`${command}\`, resolve each path, \`git add\` it and \`git rebase --continue\` until the rebase is done.`,
      '',
    ].join('\n')
    writeFileSync(join(runDir, BASE_CONFLICT_REPORT), report)
    await steps.runFailure({
      cause: 'base_conflict',
      reason: `the branch conflicts with ${base} on attempt ${state.attempt}`,
      stage: 'tests',
      phase: 'build',
      attempt: state.attempt,
      detail: { onto, paths },
    })
    if (state.attempt >= MAX_ATTEMPTS)
      await steps.block('step_failed', {
        command,
        output: [
          ...paths,
          `In ${worktree}, run \`${command}\`, resolve each path listed, \`git add\` it and run \`git rebase --continue\` until the rebase is done, then Resume.`,
        ].join('\n'),
      })
    nextAttempt(BASE_CONFLICT)
  }

  /** The pull request body's lines about the base: what was tested, and what arrived too late. */
  const testedSection = (): string => {
    const tested = readMark(runDir, 'tested')
    if (tested === null) return ''
    const untested = readUntested(runDir)
    const listed = untested.slice(0, PR_UNTESTED).map((c) => `${c.sha} ${c.subject}`)
    const more = untested.length - listed.length
    const section =
      untested.length === 0
        ? ''
        : `## Not tested with this change\n\n${[...listed, ...(more > 0 ? [`and ${more} more`] : [])].join('\n')}\n\n`
    return `Tested on \`${project.base_branch}\` at \`${tested}\`.\n\n${section}`
  }

  /** The pull request body's note on what the Verify handoff left out; '' when it left out nothing. */
  const verifyCuts = (): string => {
    const file = join(runDir, VERIFY_CUTS_FILE)
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  }

  const gateReport = () => {
    const file = join(runDir, GATE_REPORT)
    return existsSync(file) ? readFileSync(file, 'utf8') : FILES_GATE_TEXT
  }

  /**
   * Whether the build changed only what the run allows. A violation writes the report and sends
   * the run back to Build (or blocks it, on the last attempt); the test command does not run.
   */
  const gate = async (noCommit = false): Promise<boolean> => {
    const changed = await deps.git.changedPaths(worktree, project.base_branch)
    if (readAllowed(runDir) === null) await allowPlanFiles()
    const approved = readApproved(runDir)
    const copies = await readApprovedCopies(
      approved,
      [...changed.committed, ...changed.uncommitted],
      (path) => {
        try {
          return readFileSync(join(worktree, path), 'utf8')
        } catch {
          return null
        }
      },
      (path) => deps.git.fileAtHead(worktree, path),
    )
    const found = violationsOf(
      {
        committed: changed.committed,
        uncommitted: changed.uncommitted,
        excluded: readExcluded(runDir),
        allowed: readAllowed(runDir) ?? [],
        forkPoint: await deps.git.pathsAt(worktree, changed.mergeBase),
        untracked: changed.untracked,
        approvedMigrations: approved,
        ...copies,
      },
      process.platform,
    )
    await deps.sink.send([
      newEvent(
        { runId: run.id, phaseId: null, type: 'tool_call', agent: 'runner' },
        {
          tool: 'files_gate',
          target:
            found.length === 0
              ? 'every changed path is allowed'
              : `${found.length} ${found.length === 1 ? 'path' : 'paths'} the run does not allow`,
          status: found.length === 0 ? 'ok' : 'error',
          payload: { violations: found },
        },
      ),
    ])
    if (found.length === 0) return true
    writeFileSync(join(runDir, GATE_REPORT), formatViolations(found, changed.mergeBase))
    await steps.runFailure({
      cause: 'files_gate',
      reason: `the build changed ${found.length} ${found.length === 1 ? 'path' : 'paths'} the run does not allow, on attempt ${state.attempt}`,
      stage: 'tests',
      phase: 'build',
      attempt: state.attempt,
      detail: { violations: found },
    })
    if (state.attempt >= MAX_ATTEMPTS) {
      state.stage = 'tests'
      return steps.block('step_failed', {
        command: 'files gate',
        output: gateBlockOutput(found, state.attempt, noCommit),
      })
    }
    nextAttempt(FILES_GATE)
    return false
  }

  /** Starts the next Build; each cause that may not go past attempt 3 checks that before it calls. */
  const nextAttempt = (failingId: string) => {
    state.attempt += 1
    state.failingId = failingId
    state.stage = 'build'
    testOutput = undefined
  }
  /** After an accepted plan: Build may change its files, and any the owner allowed since. */
  const allowPlanFiles = async () => {
    const plan = state.planId === null ? undefined : await artifact('plan', { id: state.planId })
    const files = (plan?.data as PlanData | undefined)?.steps.flatMap((s) => s.files) ?? []
    const allowed = work.kind === 'resume' ? work.allowed_files : (work.allowed_files ?? [])
    writeAllowedFiles(runDir, [...new Set([...files, ...allowed])])
    writeApproved()
  }
  /** The remote branch's commit a continuing run began on. */
  const startHead = () => readFileSync(join(runDir, START_HEAD_FILE), 'utf8').trim()
  /**
   * A continuing run's check of its pull request: null while it is open; else the run's end, with
   * nothing pushed, naming the pull request and its state. A gh that fails throws, and blocks.
   */
  const notOpen = async () => {
    if (continuing === null) return null
    if (!(await deps.git.opensPullRequests(project.github_repo)))
      throw new GitError('gh pr view', NO_GH)
    const state = await deps.git.prState(project.repo_path, {
      githubRepo: project.github_repo,
      number: continuing.pr_number,
    })
    if (state !== 'MERGED' && state !== 'CLOSED') return null
    return {
      outcome: 'failed' as const,
      extra: {
        reason: `pull request #${continuing.pr_number} was ${state.toLowerCase()} on GitHub while the changes were being made; nothing was pushed`,
        pr_state: state,
        failure: steps.failureOf({
          cause: 'pr_closed',
          reason: `pull request #${continuing.pr_number} was ${state.toLowerCase()} on GitHub while the changes were being made; nothing was pushed`,
          stage: 'pr',
          detail: { pr_number: continuing.pr_number, pr_state: state },
        }),
      },
    }
  }
  let approvedClaim: ApprovedMigration[] = []
  const writeApproved = () => {
    if (approvedClaim.length > 0) writeApprovedMigrations(runDir, approvedClaim)
  }

  return steps.carry(where, async () => {
    if (run.kind !== 'delivery') throw new End('failed', 'a spec run is not a delivery run')
    // A claim in the old form (plain strings) would allow a path without a content check.
    const claimed = work.approved_migrations ?? []
    if (!isApprovedList(claimed))
      throw new End(
        'failed',
        'the claim’s approved_migrations is not a list of { path, content } entries; the board and the runner are out of step',
      )
    approvedClaim = claimed
    if (deps.box === undefined) prepareRunDir(runDir)
    else prepareContainerRunDir(runDir)
    // A kept clone whose folder is gone is made again before the first git step on it.
    await deps.git.ensureClone(project)
    writeBaseBranch(runDir, project.base_branch)
    if (work.kind === 'resume') {
      if (work.allowed_files.length > 0) writeAllowedFiles(runDir, work.allowed_files)
      writeApproved()
    }

    // A Plan-stage resume refreshes the base instead (and remakes the links there).
    const refreshAtPlan =
      work.kind === 'resume' && work.checkpoint.stage === 'plan' && kept === null
    let refreshed = false

    if (work.kind === 'resume' && state.stage !== 'prepare') {
      if (!existsSync(worktree)) {
        // A Verify that continues its session would else go on with nothing installed. Marked
        // before the worktree is made, so a runner that stops in between still knows.
        if (startRun) writeFileSync(join(runDir, TESTS_OWED_FILE), '')
        // The refresh at Plan runs setup itself; any other stage runs it here.
        await steps.recreate({
          caller: 'delivery_resume',
          repo: project.repo_path,
          branch,
          add: () => deps.git.addWorktreeOnBranch(project.repo_path, branch, worktree),
          ...(refreshAtPlan
            ? {}
            : {
                setup: {
                  command: earlySetup,
                  base: project.base_branch,
                  after: async () =>
                    writeExcluded(runDir, earlySetup === null ? [] : await uncommitted(), worktree),
                },
              }),
        })
      } else if ((await deps.git.currentBranch(worktree).catch(() => null)) !== branch) {
        // A rebase of the run's branch in progress has HEAD detached: that is not a lost worktree.
        const half = await deps.git.rebaseInProgress(worktree, branch).catch(() => null)
        if (half === null) {
          const now = await deps.git.currentBranch(worktree).catch(() => null)
          if (now === null)
            throw new End('failed', "the run's worktree is gone", { cause: 'worktree_gone' })
          await blockOffBranch(now)
        }
        // Build continues with the rebase in place, and the tests stage handles it (R4).
        if (state.stage !== 'build' && state.stage !== 'tests')
          await steps.block('step_failed', {
            command: 'git rebase',
            output: `A rebase of ${branch} is in progress in ${worktree}. Abort it with \`git rebase --abort\`, then Resume.`,
          })
      }
      if (!refreshAtPlan) {
        await steps.restoreLinkedCheckouts()
        // The builder's unfinished edits are still here: only what setup adds is the runner's.
        const before = deps.box === undefined ? [] : await uncommitted()
        await steps.setupInContainer(earlySetup, project.base_branch, () => excludeMade(before))
      }
    }

    if (kept !== null) state.planId = kept.artifact_id

    for (;;) {
      await steps.stopIfShuttingDown()
      switch (state.stage) {
        case 'prepare': {
          await steps.checkpoint()
          if (continuing !== null) {
            // The pull request must still be open before anything is made.
            const closed = await notOpen()
            if (closed !== null) return closed
          }
          if (work.kind === 'resume') {
            // A prepare that stopped partway may have left either half behind.
            await steps.removeWorktree('delivery_prepare', project.repo_path, worktree)
            // A continuing run's branch is the pull request's: it is set afresh, never deleted.
            if (continuing === null)
              await deps.git.deleteBranch(project.repo_path, branch).catch(() => undefined)
          }
          // Before the worktree and any phase: origin's branch names settle the name pushed to.
          if (continuing === null && run.remote_branch == null) {
            const free = await deps.git.freeBranchName(project.repo_path, branch)
            if (free !== branch) await nameRemote(free)
          }
          if (continuing === null)
            await deps.git.prepareWorktree(project.repo_path, project.base_branch, branch, worktree)
          else
            writeFileSync(
              join(runDir, START_HEAD_FILE),
              await deps.git.prepareContinuingWorktree(project.repo_path, branch, worktree),
            )
          await steps.prepareLinkedCheckouts()
          // The ignored paths of a worktree just made are the runner's own; setup adds to them.
          writeIgnored(runDir, await deps.git.ignoredPaths(worktree))
          await steps.runSetup(earlySetup, undefined, project.base_branch)
          // What setup left in the worktree is the runner's doing, not the builder's.
          writeExcluded(runDir, earlySetup === null ? [] : await uncommitted(), worktree)
          // A Start task's scaffold is not written yet: only the program its first command names
          // can be looked for.
          if (startRun) {
            const command = project.setup_command ?? project.test_command
            const lacking = await missingProgram(
              command,
              worktree,
              childEnv(process.env),
              deps.config.projectShell ?? 'sh',
              deps.box,
            )
            if (lacking !== null)
              await steps.block('step_failed', {
                command,
                output:
                  deps.box === undefined
                    ? `No command \`${lacking}\` resolves on the runner's machine: install it, then Resume.`
                    : `The run’s container has no command \`${lacking}\`: its image lacks it. Set the project’s image, in its settings, to one built FROM ${DEFAULT_IMAGE} that has it, then Resume.`,
              })
          }
          // A command that cannot exist is no failure of the code: no Plan, no Build.
          const missing = startRun
            ? null
            : await deps.checkCommand(
                project.test_command,
                worktree,
                childEnv(process.env),
                deps.config.projectShell,
                deps.box,
              )
          if (missing !== null)
            await steps.block('cannot_run', {
              missing: 'command',
              command: project.test_command,
              message: missing.message,
              output: [missing.message, CHANGE_COMMAND].join('\n'),
            })
          state.stage = kept === null ? 'plan' : 'build'
          if (kept !== null) await allowPlanFiles()
          state.attempt = 1
          break
        }
        case 'plan': {
          // Only a checkpoint from before the plan was copied lands here: Build, no planner.
          if (kept !== null) {
            await allowPlanFiles()
            state.stage = 'build'
            state.attempt = 1
            break
          }
          let note: string | null = null
          let answered = false
          if (refreshAtPlan && !refreshed) {
            refreshed = true
            const saved = readPendingAnswer(runDir)
            const nudge = state.message === INTERRUPTED
            const replaced = nudge && saved !== null
            if (replaced) state.message = saved.kind === 'words' ? saved.text : null
            const approve = state.phase !== null && state.message === null
            if (approve) writePendingAnswer(runDir, { kind: 'approved' })
            else if (state.message !== null && !nudge) {
              writePendingAnswer(runDir, { kind: 'words', text: state.message })
            }
            answered = approve || (state.message !== null && (!nudge || replaced))
            note = await steps.refreshBase(
              'plan',
              project.repo_path,
              project.base_branch,
              earlySetup,
            )
            if (replaced) await steps.savedAnswerSent(approve)
            // A plan the owner approved at the gate: the phase ends, and Build starts (spec §5).
            if (approve) {
              await steps.endPhase(true)
              await allowPlanFiles()
              state.stage = 'build'
              state.attempt = 1
              await steps.checkpoint()
              clearPendingAnswer(runDir)
              break
            }
          }
          const result = await steps.phaseStep('plan', handoffFor('plan'), {
            note,
            delivered: () => {
              if (answered) clearPendingAnswer(runDir)
            },
          })
          if (!result.ok) await steps.failPhase('plan')
          const plan = await artifact('plan', { phaseId: result.record.phaseId })
          if (plan === undefined) {
            await steps.endPhase(false)
            throw new End('failed', 'the planner saved no plan', {
              cause: 'phase_failed',
              phase: 'plan',
              attempt: state.attempt,
            })
          }
          state.planId = plan.id
          if ((plan.data as PlanData).confidence !== 'high') {
            await steps.checkpoint()
            try {
              await deps.sink.send([
                newEvent(
                  { runId: run.id, phaseId: result.record.phaseId, type: 'approval_requested' },
                  {
                    payload: {
                      approval_id: randomUUID(),
                      kind: 'plan',
                      question: PLAN_QUESTION,
                      context_md: plan.body_md,
                    },
                  },
                ),
              ])
            } catch (error) {
              // sink.send flushes older queued events first, so a 4xx on one of those reads as a
              // gate refusal too (AIDP-28).
              if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
                await steps.endPhase(false)
                throw new End('failed', gateRefusal(error), {
                  cause: 'board_refused',
                  detail: boardRefusal(error).detail,
                })
              }
              throw error
            }
            throw new Release()
          }
          await steps.endPhase(true)
          await allowPlanFiles()
          state.stage = 'build'
          state.attempt = 1
          break
        }
        case 'build': {
          if (state.attempt === 1 && readMark(runDir, 'build') === null)
            writeMark(runDir, 'build', await deps.git.mergeBase(worktree, project.base_branch))
          const base = project.base_branch
          const originFile = join(runDir, BUILD_ORIGIN_FILE)
          const buildOptions = {
            baseBranch: base,
            // A resumed Build is told when the base moved; its branch is not moved here.
            resumeNote: async () => {
              await deps.git.fetchBase(project.repo_path, base)
              const to = await deps.git.revParse(worktree, `origin/${base}`)
              const from = existsSync(originFile) ? readFileSync(originFile, 'utf8').trim() : null
              if (from === null || from === to) return null
              return buildMovedNote({
                base,
                from,
                to,
                commits: await deps.git.commitCount(worktree, from, to),
                paths: await deps.git.changedBetween(worktree, from, to),
              })
            },
            processBegins: async () =>
              writeFileSync(originFile, await deps.git.revParse(worktree, `origin/${base}`)),
          }
          let result = await steps.phaseStep('build', handoffFor('build'), buildOptions)
          const stopOf = async (phaseId: string) =>
            (await getRun()).artifacts
              .filter((a) => a.kind === 'build_report' && a.phase_id === phaseId)
              .map((a) => (a.data as { stop?: StopData } | null)?.stop)
              .filter((v): v is StopData => v !== undefined)
              .at(-1)
          // A Build a failed Verify started is resumed once for the tests that report marks `none`
          // and this attempt has no entry for. A process resumed for it that ends badly goes on.
          const failingReport =
            state.failingId !== null && !RUNNER_CAUSES.includes(state.failingId)
              ? await artifact('verify_report', { id: state.failingId })
              : undefined
          const proofs = (failingReport?.data as ReportData | undefined)?.proofs
          const unsaved = async () => {
            const view = await getRun()
            const ids = new Set(
              view.phases
                .filter((p) => p.name === 'build' && p.attempt === state.attempt)
                .map((p) => p.id),
            )
            ids.add(result.record.phaseId)
            return unsavedProofs(
              proofs,
              view.artifacts.flatMap((a) =>
                a.kind === 'build_report' && a.phase_id !== null && ids.has(a.phase_id)
                  ? ((a.data as { tests?: BuildEntry[] } | null)?.tests ?? [])
                  : [],
              ),
            )
          }
          if (proofs !== undefined && (await stopOf(result.record.phaseId)) === undefined) {
            if (!resumedForProofs(runDir, state.attempt) && result.ok) {
              const missing = await unsaved()
              if (missing.length > 0) {
                markResumedForProofs(runDir, state.attempt)
                state.message = resumeMessage(missing)
                result = await steps.phaseStep('build', handoffFor('build'), buildOptions)
              }
            }
          }
          const resumedForTests = proofs !== undefined && resumedForProofs(runDir, state.attempt)
          if (!result.ok && !resumedForTests) await steps.failPhase('build')
          if (resumedForTests) {
            const left = await unsaved()
            if (left.length > 0)
              await steps.runnerEvent({
                tool: 'unsaved_proofs',
                target: `${left.length} test${left.length === 1 ? '' : 's'} still without an entry after the resume`,
                status: 'error',
                payload: { tests: left, attempt: state.attempt },
              })
          }
          await steps.endPhase(true)
          // A Build that stopped at its spec's gate, with no change, blocks here, at stage build.
          const stop = await stopOf(result.record.phaseId)
          if (stop !== undefined && (await stopStands())) {
            await steps.runFailure({
              cause: 'build_stopped',
              reason: `the Build stopped at its spec’s gate: ${stop.check.slice(0, 200)}`,
              stage: 'build',
              phase: 'build',
              attempt: state.attempt,
              detail: { check: stop.check, result: stop.result, why: stop.why },
            })
            await steps.block('step_failed', stoppedBuildBlock(stop))
          }
          // The Build handoff read the record at its start; this round's tests stage fills it afresh.
          clearUndone(runDir)
          state.stage = 'tests'
          // A Build that fixed nothing is not tested again: the same failure would come back.
          const gateHead = join(runDir, GATE_HEAD)
          if (state.failingId !== null && !RUNNER_CAUSES.includes(state.failingId)) {
            // A round a failed Verify started that changed nothing: another Verify would judge the same tree.
            const tested = readMark(runDir, 'tested')
            const failing = await artifact('verify_report', { id: state.failingId })
            if (
              failing !== undefined &&
              tested !== null &&
              existsSync(gateHead) &&
              (await deps.git.head(worktree)) === readFileSync(gateHead, 'utf8').trim() &&
              !(await getRun()).artifacts.some(
                (a) => a.kind === 'build_report' && a.phase_id === result.record.phaseId,
              )
            ) {
              await deps.git.fetchBase(project.repo_path, base)
              const left = new Set(readExcluded(runDir))
              if (
                (await deps.git.revParse(worktree, `origin/${base}`)) === tested &&
                (await uncommitted()).every((path) => left.has(path))
              ) {
                const verdicts = failing.data as ReportData
                const runs = new Set(
                  (await getRun()).artifacts
                    .filter((a) => a.kind === 'verify_report')
                    .map((a) => a.phase_id),
                ).size
                throw new End(
                  'failed',
                  unchangedBuildReason(
                    state.attempt,
                    runs,
                    verdicts.criteria,
                    result.record.summary,
                    verdicts.notes,
                  ),
                  {
                    cause: 'no_change',
                    stage: 'build',
                    phase: 'build',
                    attempt: state.attempt,
                    detail: { summary: result.record.summary },
                  },
                )
              }
            }
          }
          if (
            state.failingId === TEST_COMMAND &&
            existsSync(gateHead) &&
            (await deps.git.head(worktree)) === readFileSync(gateHead, 'utf8').trim()
          ) {
            const { command, setup } = failedCommand()
            await steps.block('step_failed', {
              command,
              output: namingSetup(unchangedBlockOutput(fix(command)), setup),
              ...readFailedCommand(runDir),
            })
          }
          break
        }
        case 'tests': {
          await steps.checkpoint()
          const base = project.base_branch
          // A rebase left in progress is a conflict: the builder's, or one a resume found.
          const half = await deps.git.rebaseInProgress(worktree, branch)
          if (half !== null) {
            const paths = await deps.git.unmergedPaths(worktree)
            await deps.git.rebaseAbort(worktree)
            await baseConflict(half.onto, paths, true)
            break
          }
          const offTests = await offBranch()
          if (offTests !== null) await blockOffBranch(offTests)
          await deps.git.fetchBase(project.repo_path, base)
          // A continuing run's branch already holds commits: it made none when HEAD has not moved.
          const made =
            continuing === null
              ? (await deps.git.newCommits(worktree, base)) > 0
              : (await deps.git.head(worktree)) !== startHead()
          if (!made) {
            // Nothing to test: no undo, setup, rebase or test command; the builder's edits stay.
            if (!(await gate(true))) break
            await steps.stopIfShuttingDown()
            const noCommit = {
              cause: 'no_commit' as const,
              reason: `the build made no commit on attempt ${state.attempt}`,
              stage: 'tests' as const,
              phase: 'build' as const,
              attempt: state.attempt,
            }
            if (state.attempt >= MAX_ATTEMPTS) {
              const { reason, ...failure } = noCommit
              throw new End('failed', reason, failure)
            }
            await steps.runFailure(noCommit)
            nextAttempt(NO_COMMIT)
            break
          }
          const rebaseOwed = !(await deps.git.baseIsAncestor(worktree, base))
          if (await steps.setupOwed(earlySetup, base)) {
            await steps.undoUncommitted(base)
            if (!rebaseOwed) {
              await steps.runSetup(earlySetup, excludeLeft, base)
              writeExcluded(runDir, await uncommitted(), worktree)
            }
          }
          if (!(await gate())) break
          if (rebaseOwed) {
            await steps.undoUncommitted(base)
            const from = await deps.git.mergeBase(worktree, base)
            const to = await deps.git.revParse(worktree, `origin/${base}`)
            const { conflicts } = await deps.git.rebase(worktree, base)
            if (conflicts.length > 0) {
              await baseConflict(to, conflicts, false)
              break
            }
            const commits = await deps.git.commitCount(worktree, from, to)
            await steps.runnerEvent({
              tool: 'base_rebase',
              target: `rebased onto ${to}, ${commits} commits later`,
              status: 'ok',
              payload: {
                from,
                to,
                commits,
                paths: await deps.git.changedBetween(worktree, from, to),
              },
            })
            await steps.runSetup(earlySetup, excludeLeft, base)
            writeExcluded(runDir, earlySetup === null ? [] : await uncommitted(), worktree)
          }
          // Verify may not move the branch that is pushed: the push stage compares against this.
          writeFileSync(join(runDir, GATE_HEAD), await deps.git.head(worktree))
          writeMark(runDir, 'tested', await deps.git.revParse(worktree, `origin/${base}`))
          const ran = await tests()
          await steps.stopIfShuttingDown()
          if (await actOnTests(ran)) state.stage = 'verify'
          break
        }
        case 'verify': {
          let result
          try {
            // A continued session is given no handoff, so nothing else would run them.
            if (state.phase !== null && existsSync(join(runDir, TESTS_OWED_FILE)))
              await testsBeforeVerify()
            result = await steps.phaseStep('verify', handoffFor('verify'))
            // However the phase ended, what the verifier left is undone, as the builder's would be.
            await steps.undoVerifierFiles(project.base_branch)
          } catch (error) {
            if (!(error instanceof TestsNotPassed)) throw error
            await steps.stopIfShuttingDown()
            await actOnTests(error.result)
            // The board's checkpoint still names the verify phase just ended: replace it now.
            await steps.checkpoint()
            break
          }
          if (!result.ok) await steps.failPhase('verify')
          const report = await artifact('verify_report', { phaseId: result.record.phaseId })
          if (report === undefined) {
            await steps.endPhase(false)
            throw new End('failed', 'the verifier saved no report', {
              cause: 'phase_failed',
              phase: 'verify',
              attempt: state.attempt,
            })
          }
          await steps.endPhase(true)
          const verdicts = report.data as ReportData
          if (
            verdicts.criteria.every((c) => c.status !== 'fail') &&
            (verdicts.notes ?? []).every((n) => n.status !== 'dropped')
          )
            state.stage = 'push'
          else {
            const failedIds = verdicts.criteria.filter((c) => c.status === 'fail').map((c) => c.id)
            const judgedByRunner =
              state.failingId !== null && RUNNER_CAUSES.includes(state.failingId)
            const another =
              state.attempt < MAX_ATTEMPTS || (state.attempt === MAX_ATTEMPTS && judgedByRunner)
            if (!another) {
              const reports = (await getRun()).artifacts.filter((a) => a.kind === 'verify_report')
              const runs = new Set(reports.map((a) => a.phase_id)).size
              throw new End(
                'failed',
                verifyFailedReason(state.attempt, runs, verdicts.criteria, verdicts.notes),
                {
                  cause: 'attempt_limit',
                  stage: 'verify',
                  phase: 'verify',
                  attempt: state.attempt,
                  detail: { criteria: failedIds },
                },
              )
            }
            await steps.runFailure({
              cause: 'verify_failed',
              reason: verifyFailedReason(
                state.attempt,
                new Set(
                  (await getRun()).artifacts
                    .filter((a) => a.kind === 'verify_report')
                    .map((a) => a.phase_id),
                ).size,
                verdicts.criteria,
                verdicts.notes,
              ),
              stage: 'verify',
              phase: 'verify',
              attempt: state.attempt,
              detail: { criteria: failedIds },
            })
            nextAttempt(report.id)
          }
          break
        }
        case 'push': {
          await steps.checkpoint()
          // Absent only for a run started before the gate existed.
          const gateHead = join(runDir, GATE_HEAD)
          if (existsSync(gateHead)) {
            const built = readFileSync(gateHead, 'utf8').trim()
            const now = await deps.git.head(worktree)
            if (now !== built)
              throw new End(
                'failed',
                `Verify changed the branch: HEAD is ${now}, Build ended on ${built}`,
              )
          }
          const offPush = await offBranch()
          if (offPush !== null) await blockOffBranch(offPush)
          // A base commit that arrived after the tests is recorded, never a reason to stop.
          const tested = readMark(runDir, 'tested')
          if (tested !== null) {
            const base = project.base_branch
            await deps.git.fetchBase(project.repo_path, base)
            const now = await deps.git.revParse(worktree, `origin/${base}`)
            if (now === tested) clearUntested(runDir)
            else {
              const commits = await deps.git.logRange(worktree, tested, `origin/${base}`)
              writeUntested(runDir, commits)
              await steps.runnerEvent({
                tool: 'base_check',
                target: `${commits.length} commits reached ${base} after the tests`,
                status: 'error',
                payload: { tested, now, commits },
              })
            }
          }
          if (continuing === null) {
            const resolved = await deps.git.resolveRemoteName(
              project.repo_path,
              worktree,
              branch,
              remote,
              project.base_branch,
            )
            if (resolved.changed) await nameRemote(resolved.name)
            await steps.leaveIfRefused()
            await deps.git.pushTo(worktree, branch, remote)
          } else {
            await steps.leaveIfRefused()
            // Checked again just before: the pull request may have merged while Build ran.
            const closed = await notOpen()
            if (closed !== null) return closed
            await deps.git.pushLeased(worktree, branch, startHead())
          }
          state.stage = 'pr'
          break
        }
        case 'pr': {
          await steps.checkpoint()
          // With neither a token nor gh the pushed branch is the run's end: no pull request is
          // looked for or opened. A continuing run needs its pull request, and blocks.
          if (!(await deps.git.opensPullRequests(project.github_repo))) {
            if (continuing !== null) throw new GitError('gh pr edit', NO_GH)
            return { outcome: 'review' as const, extra: {} }
          }
          const report = (await getRun()).artifacts.filter((a) => a.kind === 'verify_report').at(-1)
          const managed = isManagedProject(project.key, deps.config.boardProjectKey)
          const body = pullRequestBody({
            managed,
            taskKey: task.key,
            run: run.number,
            specVersion: specOf().version,
            tested: testedSection(),
            cuts: verifyCuts(),
            report: report?.body_md ?? '',
            renamed: remote !== branch,
          })
          await steps.leaveIfRefused()
          if (continuing !== null) {
            // The pull request stands: only its body is rewritten.
            await deps.git.editPrBody(worktree, {
              githubRepo: project.github_repo,
              number: continuing.pr_number,
              body,
            })
            return {
              outcome: 'review' as const,
              extra: {
                pr_number: continuing.pr_number,
                pr_url:
                  continuing.pr_url ??
                  `https://github.com/${project.github_repo}/pull/${continuing.pr_number}`,
              },
            }
          }
          // A run stopped after `gh pr create` already has its pull request: it is taken.
          const pr =
            (await deps.git.findPr(worktree, {
              githubRepo: project.github_repo,
              branch: remote,
            })) ??
            (await deps.git.createPr(worktree, {
              githubRepo: project.github_repo,
              base: project.base_branch,
              branch: remote,
              title: managed ? task.title : `${task.key}: ${task.title}`,
              body,
            }))
          return { outcome: 'review' as const, extra: { pr_number: pr.number, pr_url: pr.url } }
        }
        case 'spec':
          throw new End('failed', 'a spec run is not a delivery run')
      }
    }
  })
}

/** What a resumed Build is told when the base moved since its last process began. */
function buildMovedNote(change: {
  base: string
  from: string
  to: string
  commits: number
  paths: string[]
}): string {
  const listed = change.paths.slice(0, NOTE_PATHS)
  const more = change.paths.length - listed.length
  return [
    `The base branch moved since your last process began. It began with origin/${change.base} at ${change.from}; it is now at ${change.to}, ${change.commits} ${change.commits === 1 ? 'commit' : 'commits'} later.`,
    'Paths changed between them:',
    ...listed,
    ...(more > 0 ? [`and ${more} more`] : []),
    'The branch was not moved. The tests stage rebases it onto the base.',
  ].join('\n')
}

/**
 * A run cancelled while paused or blocked: its worktree goes; the board has already ended it.
 * The path is the runner's own convention, since the board learns a worktree's path only from a
 * run's end.
 */
export async function cleanUp(
  work: Extract<Work, { kind: 'cleanup' }>,
  deps: { git: Git; config: RunnerConfig; clock?: () => Date },
): Promise<void> {
  const paths = runPaths(deps.config.home, work.run.id)
  // No token here, so the removals are logged and not sent to the board.
  const ctx: LogContext = {
    home: deps.config.home,
    runId: work.run.id,
    clock: deps.clock ?? (() => new Date()),
  }
  await removeLinked(deps.git, paths.linked, paths.runDir, ctx, 'cleanup').catch(() => undefined)
  const worktree = work.run.worktree_path ?? paths.worktree
  await removeCheckout(ctx, deps.git, work.run.repo_path, 'cleanup', worktree)
}

/** The reason a refused plan gate gives: a plain sentence, never the status line or the body. */
function gateRefusal(error: ApiError): string {
  const body = error.body as { details?: { findings?: unknown } } | undefined
  const findings = Array.isArray(body?.details?.findings) ? body.details.findings : []
  const named = findings
    .filter(
      (f): f is { field: string; code: string } =>
        typeof f?.field === 'string' && typeof f?.code === 'string',
    )
    .map((f) => `${f.field} is ${f.code.replaceAll('_', ' ')}`)
  return named.length === 0
    ? 'The board refused the plan gate.'
    : `The board refused the plan gate: ${named.join('; ')}.`
}
