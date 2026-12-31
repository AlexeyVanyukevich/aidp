import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, type BoardApi } from '../../src/api.js'
import { checkTestCommand } from '../../src/command-check.js'
import type {
  ArtifactView,
  Checkpoint,
  RunnerEvent,
  RunView,
  RunWork,
  Work,
} from '../../src/contract.js'
import type { DeliveryDeps, Phases } from '../../src/delivery.js'
import { Git, GitError } from '../../src/git.js'
import type { PhaseRecord, StepResult } from '../../src/phases/phase.js'
import type { Refusal } from '../../src/refusal.js'
import type { ProofRow } from '../../src/unsaved-proofs.js'
import { EventSink } from '../../src/sink.js'
import { LOG_FILE, type LogLine } from '../../src/worktree-log.js'

export const NOW = new Date('2026-11-03T10:00:00.000Z')

export const RUN: RunWork = {
  id: '00000000-0000-4000-8000-000000000001',
  number: 2,
  kind: 'delivery',
  spec_version: 1,
  note: null,
  task: { id: 't', key: 'PAY-1', title: 'Retry', description_md: '', budget_usd: null },
  spec: {
    version: 1,
    body_md: '## Requirements\n1. R1 – x',
    criteria: [{ id: 'AC1', requirements: ['R1'], text: 'x' }],
  },
  project: {
    key: 'PAY',
    repo_path: '/repo',
    github_repo: 'owner/pay',
    base_branch: 'main',
    test_command: 'npm test',
    setup_command: null,
  },
}
export const RUN_DIR = (home: string) => join(home, 'runs', RUN.id)
export const START: Extract<Work, { kind: 'start' }> = { kind: 'start', run: RUN }
export const BRANCH = 'board/PAY-1-r2'

/** What one process of a phase does. */
export type Act =
  | 'ok'
  | 'paused'
  | 'cancelled'
  | 'shutdown'
  | 'fails'
  | 'gone'
  | 'moved'
  | 'moved-paused'
  | 'moved-cancelled'
  | 'moved-shutdown'
  | 'ceiling'
export type Verdict =
  'pass' | 'fail' | 'fail-twice' | 'owner-pass' | 'owner-fail' | 'withdrawn-pass' | 'no-report'
export interface Script {
  /** The runner's `retryWaitsMs`; absent, the default 1, 5 and 15 minutes. */
  retryWaitsMs?: number[]
  /** The board's own project key; the default `PAY` makes the harness's runs the board's own. */
  boardProjectKey?: string
  /** Per phase and attempt, what each of its processes does in turn: `{ 'build-1': ['paused', 'ok'] }`. */
  acts?: Record<string, Act[]>
  /** The confidence of each plan the planner saves, in turn. */
  confidence?: ('high' | 'medium')[]
  savesPlan?: boolean
  commits?: number[]
  verdicts?: Verdict[]
  /** The `proofs` each verify report carries, per Verify in turn; none is a report without `proofs`. */
  proofs?: (ProofRow[] | undefined)[]
  /**
   * Per build phase and attempt, the test names each of its processes saves with `save_build_report`,
   * in turn: `{ 'build-2': [['T1'], ['T2']] }`. A process without a list saves nothing.
   */
  buildSaves?: Record<string, string[][]>
  /** The build phases and attempts whose first process saves a stop. */
  buildStops?: string[]
  /** What each push does, in turn. */
  push?: ('ok' | 'fails')[]
  prOpen?: boolean
  /** The runner has no GitHub CLI: its `Git` opens no pull requests (AIDP-298). */
  noGh?: boolean
  hasMessages?: boolean
  worktreeGone?: boolean
  /** What the board answers to the gate's event, instead of accepting it. */
  refuse?: ApiError
  /** The worktree as a resumed run finds it. */
  initial?: { committed?: string[]; uncommitted?: string[] }
  /** The worktree after each build that ends ok, in turn: its committed and uncommitted paths. */
  trees?: { committed?: string[]; uncommitted?: string[] }[]
  /** Paths each run of the test command writes, in turn. */
  testWrites?: string[][]
  /** The 1-based calls of `changedPaths` that fail with a GitError. */
  changedFails?: number[]
  /** The gitignored paths the worktree holds as the run starts (an ignored directory ends in `/`). */
  ignored?: string[]
  /** Ignored paths each run of the setup command adds, in turn. */
  setupIgnores?: string[][]
  /** Ignored paths each run of the test command adds, in turn. */
  testIgnores?: string[][]
  /** What every Verify process leaves in the worktree, however it ends. */
  verifierLeaves?: { uncommitted?: string[]; ignored?: string[]; files?: Record<string, string> }
  /** Paths of the worktree that git does not track: an undo deletes their file. */
  untracked?: string[]
  /** The paths the fork point holds; none unless set. */
  forkPaths?: string[]
  /** Paths the worktree holds once setup has run. */
  afterSetup?: string[]
  /** The worktree's HEAD once each Verify that ends ok has run, in turn. */
  verifyHeads?: string[]
  /** What the worktree's current branch reads once the first Verify phase has ended. */
  branchAfterVerify?: string
  /** What each run of the test command returns, in turn, over a passing run; none is a pass. */
  testResults?: {
    exitCode?: number | null
    timedOut?: boolean
    output?: string
    truncated?: boolean
    sleptMs?: number
  }[]
  /** Files the prepared worktree holds, by path: the directory is made only when this is set. */
  worktreeFiles?: Record<string, string>
  /** The static check of the test command: passes by default; `real` runs the module itself. */
  commandCheck?: 'real' | { missing: string }
  /** The diff each Verify handoff reads, in turn (the last repeats); `+change` when none. */
  diffs?: string[]
  /** The paths the diff's listing returns; the diff's own `diff --git` paths when none. */
  diffPaths?: string[]
  /** The worktree's HEAD once each Build that ends ok has run, in turn; none leaves it be. */
  buildHeads?: (string | undefined)[]
  setupCommand?: string
  /** The exit code of each run of the setup command, in turn; 0 when unlisted. */
  setupExits?: number[]
  /** What each run of the setup command returns, in turn, over its exit code. */
  setupResults?: NonNullable<Script['testResults']>
  /** The daemon begins to stop while the test command runs (AIDP-265). */
  stopDuringTests?: boolean
  /** The commit, commit count and paths the fast-forward moves the base by. */
  moveTo?: { head: string; commits?: number; paths?: string[] }
  /** Which refresh step fails with a GitError. */
  fails?: 'fetch' | 'ff' | 'link'
  /** The phase calls throw instead of returning. */
  phaseThrows?: boolean | Error
  /** The base has moved on from the commit the branch holds before Build starts, with no rebase done. */
  forkMoved?: boolean
  /** `revParse`, which only a Build's base commits call before the tests stage, throws a GitError. */
  revParseFails?: boolean
  /** Every `start` phase call throws this instead of returning. */
  startThrows?: Error
  /** What the board answers to `run_end`, instead of accepting it. */
  runEndFails?: Error
  /** What `git worktree remove` rejects with. */
  removeFails?: Error
  /** The branch of the run no longer exists. */
  branchGone?: boolean
  /** Adding a worktree again creates the directory, then rejects with a GitError. */
  recreateFails?: boolean
  /** Origin has no base branch: the run's own detached worktree is refused with the board's sentence. */
  baseMissing?: boolean
  /** The base's commit after each fetch, in turn; a fetch without an entry leaves it where it was. */
  fetchTo?: (string | undefined)[]
  /** The unmerged paths each rebase leaves, in turn; none (or empty) is a clean rebase. */
  conflicts?: (string[] | undefined)[]
  /** A rebase of the run's branch already in progress, with the paths it leaves unmerged. */
  rebasing?: { onto: string; paths: string[] }
  /** What the worktree's current branch reads; a rebase in progress reads HEAD. */
  branchNow?: string
  /** The run's branch the fake prepared and reads by default; a continuing run's is its own. */
  branch?: string
  /** The worktree's current branch cannot be read: the directory is not a git worktree. */
  currentBranchFails?: boolean
  /** Per phase and attempt, what each of its processes was refused with, in turn; null is not refused. */
  refusals?: Record<string, (Refusal | null)[]>
  /** Runs as each wait before a retry begins; the call's 1-based number and the run's two signals. */
  onSleep?: (n: number, signals: { cancel: AbortController; shutdown: AbortController }) => void
  /** What happens as a process ends at the ceiling: the owner cancels, the daemon stops, or a pause is asked. */
  afterCeiling?: 'cancel' | 'shutdown' | 'pause'
  /** Every rollover the phase calls make is refused as a gone session, in turn. */
  rolloverGone?: boolean
  /** The branch names origin already holds. */
  taken?: string[]
  /** Origin's branch of the remote name is someone else's, whatever the name. */
  theirs?: boolean
  /** Origin's branch listing, or its fetch in the push stage, fails with a GitError. */
  originFails?: 'list' | 'fetch'
  /** The commits that arrived on the base after the tests, as the push stage lists them. */
  untested?: { sha: string; subject: string }[]
}

export const FORK = 'b'.repeat(40)
export const ORIGIN = 'o'.repeat(40)

export function harness(script: Script) {
  const sent: RunnerEvent[] = []
  const artifacts: ArtifactView[] = []
  const calls: string[] = []
  /** The refresh's git steps and setup runs, with the phase calls, in the order they happened. */
  const order: string[] = []
  /** The uncommitted paths the worktree held as each test command started. */
  const testSaw: string[][] = []
  let setups = 0
  const gitCalls: string[] = []
  /** The body of each pull request created. */
  const prBodies: string[] = []
  const prTitles: string[] = []
  /** The head branch each pull request lookup and creation used. */
  const prBranches: string[] = []
  let diffCalls = 0
  /** Where each push and pull request was made. */
  const writes: string[] = []
  const used: Record<string, number> = {}
  let plans = 0
  let verifies = 0
  let verifiedBranch: string | undefined
  let builds = 0
  let pushes = 0
  let changedCalls = 0
  let tests = 0
  let setupRan = false
  let headNow = 'abc123'
  /** The base's commit, and the one the branch holds: they differ while a rebase is owed. */
  let origin = script.forkMoved === true ? ORIGIN : FORK
  let holds = FORK
  let fetches = 0
  let rebases = 0
  let rebasing = script.rebasing === undefined ? null : { ...script.rebasing }
  let conflictsNow: string[] = script.rebasing?.paths ?? []
  /** The commands the runner ran as the project's test command. */
  const testRuns: string[] = []
  const testOptions: Record<string, unknown>[] = []
  const setupOptions: Record<string, unknown>[] = []
  const checks: string[] = []
  const runResult = {
    exitCode: 0,
    timedOut: false,
    output: 'tests ok',
    truncated: false,
    durationMs: 5,
    sleptMs: 0,
    stopped: false,
  }
  const tree = {
    committed: [...(script.initial?.committed ?? [])],
    uncommitted: [...(script.initial?.uncommitted ?? [])],
  }

  const ended: RunView['phases'] = []
  let ignoredNow = [...(script.ignored ?? [])]
  /** The ignored paths the runner removed, in order. */
  const removedIgnored: string[] = []
  /** The untracked paths an undo deleted. */
  const deleted: string[] = []

  const api = {
    issueToken: async () => 'token',
    retire: async () => undefined,
    sendEvents: async (_t: string, events: RunnerEvent[]) => {
      for (const e of events) if (e.tool === 'files_gate') order.push('gate')
      for (const e of events) if (e.tool === 'branch_named') order.push('branch_named')
      if (script.refuse !== undefined && events.some((e) => e.type === 'approval_requested'))
        throw script.refuse
      if (script.runEndFails !== undefined && events.some((e) => e.type === 'run_end'))
        throw script.runEndFails
      sent.push(...events)
      return events.length
    },
    getRun: async () => ({
      id: RUN.id,
      status: 'running',
      phases: ended.map((p) => ({ ...p })),
      artifacts,
    }),
    phaseHasMessages: async () => script.hasMessages ?? false,
  } as unknown as BoardApi

  const act = (record: PhaseRecord): StepResult => {
    if (record.phase === 'verify') {
      tree.uncommitted = [...tree.uncommitted, ...(script.verifierLeaves?.uncommitted ?? [])]
      ignoredNow = [...ignoredNow, ...(script.verifierLeaves?.ignored ?? [])]
      for (const [path, text] of Object.entries(script.verifierLeaves?.files ?? {}))
        writeFileSync(join(home, 'worktrees', RUN.id, path), text)
    }
    const key = `${record.phase}-${record.attempt}`
    const n = used[key] ?? 0
    used[key] = n + 1
    const refusal = script.refusals?.[key]?.[n] ?? null
    if (refusal !== null)
      return {
        record: { ...record, summary: `${key} refused` },
        ok: false,
        stopped: 'no',
        sessionGone: false,
        refusal,
      }
    const what = script.acts?.[key]?.[n] ?? 'ok'
    if (what === 'ok' && record.phase === 'plan' && script.savesPlan !== false) {
      artifacts.push({
        id: `plan-${++plans}`,
        kind: 'plan',
        phase_id: record.phaseId,
        body_md: '1. Backoff',
        uri: null,
        data: {
          summary: 's',
          confidence: script.confidence?.[plans - 1] ?? 'high',
          steps: [{ title: 'b', requirements: ['R1'], files: ['src/retry.ts'] }],
          checks: [{ criterion: 'AC1', how: 'test' }],
        },
      })
    }
    if (what === 'ok' && record.phase === 'build') {
      builds += 1
      headNow = script.buildHeads?.[builds - 1] ?? headNow
      const next = script.trees?.[builds - 1]
      if (next !== undefined) {
        tree.committed = next.committed ?? []
        tree.uncommitted = next.uncommitted ?? []
      }
    }
    if (what === 'ok' && record.phase === 'verify') {
      headNow = script.verifyHeads?.[verifies] ?? headNow
      if (verifies === 0 && script.branchAfterVerify !== undefined)
        verifiedBranch = script.branchAfterVerify
      const verdict = script.verdicts?.[verifies++] ?? 'pass'
      const proofs = script.proofs?.[verifies - 1]
      const saves = verdict === 'no-report' ? 0 : verdict === 'fail-twice' ? 2 : 1
      for (let save = 1; save <= saves; save++)
        artifacts.push({
          id: save === 1 ? `report-${verifies}` : `report-${verifies}-${save}`,
          kind: 'verify_report',
          phase_id: record.phaseId,
          body_md: `| AC1 | ${verdict} |`,
          uri: null,
          data: {
            summary: 's',
            ...(proofs === undefined ? {} : { proofs }),
            criteria:
              verdict === 'owner-pass'
                ? [
                    { id: 'AC1', status: 'pass', evidence: 'e' },
                    { id: 'AC2', status: 'owner', evidence: 'e' },
                  ]
                : verdict === 'withdrawn-pass'
                  ? [
                      { id: 'AC1', status: 'pass', evidence: 'e' },
                      { id: 'AC2', status: 'withdrawn', evidence: 'e' },
                    ]
                  : verdict === 'owner-fail'
                    ? [
                        { id: 'AC1', status: 'fail', evidence: 'e' },
                        { id: 'AC2', status: 'owner', evidence: 'e' },
                      ]
                    : [
                        {
                          id: 'AC1',
                          status: verdict === 'fail-twice' ? 'fail' : verdict,
                          evidence: 'e',
                        },
                      ],
          },
        })
    }
    if (record.phase === 'build') {
      const names = script.buildSaves?.[key]?.[n]
      if (names !== undefined && names.length > 0)
        artifacts.push({
          id: `saved-${key}-${n}`,
          kind: 'build_report',
          phase_id: record.phaseId,
          body_md: '',
          uri: null,
          data: {
            tests: names.map((name) => ({ name, reason: 'refactor', why: 'w' })),
            base_runs: [],
          },
        })
      if (n === 0 && script.buildStops?.includes(key) === true)
        artifacts.push({
          id: `stop-${key}`,
          kind: 'build_report',
          phase_id: record.phaseId,
          body_md: '',
          uri: null,
          data: { tests: [], base_runs: [], stop: { check: 'c', result: 'r', why: 'w' } },
        })
    }
    if (what === 'ceiling') {
      if (script.afterCeiling === 'cancel') cancel.abort()
      if (script.afterCeiling === 'shutdown') shutdown.abort()
      if (script.afterCeiling === 'pause') pauseNow = true
      return {
        record: { ...record, summary: `${key} ceiling`, interrupted: true },
        ok: false,
        stopped: 'ceiling',
        sessionGone: false,
        ceiling: { context: 170_000, reference: 'ref', head: 'abc123', lastText: 'last words' },
      }
    }
    return {
      record: { ...record, summary: `${key} done` },
      ok: what === 'ok' || what === 'paused',
      stopped: /^(moved-)?(paused|cancelled|shutdown)$/.test(what)
        ? (what.replace('moved-', '') as 'paused' | 'cancelled' | 'shutdown')
        : 'no',
      sessionGone: what === 'gone',
      ...(what.startsWith('moved') ? { codeMoved: true } : {}),
    }
  }
  /** The base commits each phase call received, by call: `start build-1`, `resume build-1`, `restart build-1`. */
  const baseCommits: Record<string, readonly string[] | undefined> = {}
  const handoffs: Record<string, string> = {}
  const restarts: { phaseId: string; handoff: string }[] = []
  const rollovers: {
    record: PhaseRecord
    prompt: string
    budgetUsd: number | null
    contextCeiling: number | undefined
  }[] = []
  let pauseNow = false
  /** The budget each `start` call was given. */
  const budgets: (number | null)[] = []
  const phases: Phases = {
    start: async (input, _deps, ids, commits) => {
      order.push('phase')
      baseCommits[`start ${input.phase}-${input.attempt}`] = commits
      if (script.startThrows !== undefined) throw script.startThrows
      calls.push(`start ${input.phase}-${input.attempt}`)
      if (input.phase === 'build') budgets.push(input.budgetUsd)
      handoffs[`${input.phase}-${input.attempt}`] = input.handoff
      return act({
        runId: RUN.id,
        phaseId: ids.phaseId,
        phase: input.phase,
        attempt: input.attempt,
        sessionId: ids.sessionId,
        baseline: {},
        reported: {},
        interrupted: false,
        summary: '',
      })
    },
    resume: async (record, message, _io, _deps, commits) => {
      order.push('phase')
      baseCommits[`resume ${record.phase}-${record.attempt}`] = commits
      if (script.phaseThrows !== undefined && script.phaseThrows !== false)
        throw script.phaseThrows === true ? new Error('process did not start') : script.phaseThrows
      calls.push(`resume ${record.phase}-${record.attempt}: ${message}`)
      return act(record)
    },
    restart: async (record, handoff, _io, _deps, commits) => {
      order.push('phase')
      baseCommits[`restart ${record.phase}-${record.attempt}`] = commits
      calls.push(`restart ${record.phase}-${record.attempt}`)
      restarts.push({ phaseId: record.phaseId, handoff })
      return act(record)
    },
    rollover: async (record, prompt, io, deps, commits) => {
      order.push('phase')
      baseCommits[`rollover ${record.phase}-${record.attempt}`] = commits
      calls.push(`rollover ${record.phase}-${record.attempt}`)
      rollovers.push({
        record,
        prompt,
        budgetUsd: io.budgetUsd,
        contextCeiling: deps.contextCeiling,
      })
      if (script.rolloverGone === true) return { ...act(record), sessionGone: true }
      return act(record)
    },
    end: async (record, ok) => {
      calls.push(`end ${record.phase}-${record.attempt} ${ok ? 'ok' : 'failed'}`)
      ended.push({
        id: record.phaseId,
        name: record.phase,
        attempt: record.attempt,
        status: ok ? 'succeeded' : 'failed',
        summary_md: record.summary,
      })
    },
  }

  const freeOf = (name: string) => {
    const there = script.taken ?? []
    if (!there.includes(name)) return name
    for (let n = 2; ; n++) if (!there.includes(`${name}-${n}`)) return `${name}-${n}`
  }
  const git = {
    prepareWorktree: async (_r: string, _b: string, branch: string, dir: string) => {
      order.push('worktree')
      gitCalls.push(`worktree ${branch}`)
      if (script.worktreeFiles !== undefined) {
        mkdirSync(dir, { recursive: true })
        for (const [path, text] of Object.entries(script.worktreeFiles))
          writeFileSync(join(dir, path), text)
      }
    },
    newCommits: async () => script.commits?.[Math.max(builds - 1, 0)] ?? 1,
    diff: async () => {
      const list = script.diffs ?? ['+change']
      return list[Math.min(diffCalls++, list.length - 1)] ?? ''
    },
    diffPaths: async () =>
      script.diffPaths ??
      [
        ...(script.diffs?.[Math.max(diffCalls - 1, 0)] ?? '').matchAll(/^diff --git a\/(.*) b\//gm),
      ].map((m) => m[1] ?? ''),
    head: async () => headNow,
    changedPaths: async () => {
      changedCalls += 1
      if (script.changedFails?.includes(changedCalls))
        throw new GitError('git -C wt merge-base HEAD origin/main', 'fatal: bad revision')
      return {
        mergeBase: holds,
        committed: [...tree.committed],
        uncommitted: [...tree.uncommitted],
        untracked: [...(script.untracked ?? [])],
      }
    },
    pathsAt: async (_dir: string, commit: string) =>
      commit === holds ? [...(script.forkPaths ?? [])] : [],
    currentBranch: async () => {
      if (script.currentBranchFails === true)
        throw new GitError('git rev-parse', 'not a git repository')
      return rebasing !== null
        ? 'HEAD'
        : (verifiedBranch ?? script.branchNow ?? script.branch ?? BRANCH)
    },
    mergeBase: async () => holds,
    revParse: async () => {
      if (script.revParseFails === true)
        throw new GitError('git -C wt rev-parse --verify origin/main', 'fatal: bad revision')
      return origin
    },
    baseIsAncestor: async () => holds === origin,
    unmergedPaths: async () => [...conflictsNow],
    rebaseInProgress: async () => (rebasing === null ? null : { onto: rebasing.onto }),
    rebaseAbort: async () => {
      order.push('abort')
      rebasing = null
      conflictsNow = []
    },
    rebase: async () => {
      order.push('rebase')
      const paths = script.conflicts?.[rebases] ?? []
      rebases += 1
      if (paths.length > 0) {
        rebasing = { onto: origin, paths }
        conflictsNow = paths
        return { conflicts: paths }
      }
      holds = origin
      headNow = `rebased-${rebases}`
      return { conflicts: [] }
    },
    logRange: async () => script.untested ?? [],
    deleteBranch: async () => {
      gitCalls.push('delete branch')
    },
    freeBranchName: async (_repo: string, name: string) => {
      order.push('origin names')
      if (script.originFails === 'list')
        throw new GitError('git -C /repo ls-remote --heads origin', 'fatal: no network')
      return freeOf(name)
    },
    resolveRemoteName: async (_repo: string, _dir: string, local: string, remote: string) => {
      order.push('origin check')
      if (script.originFails === 'fetch')
        throw new GitError(`git -C /repo fetch origin ${remote}`, 'fatal: no network')
      const there = (script.taken ?? []).includes(remote)
      if (!there || script.theirs !== true) return { name: remote, changed: false }
      return { name: freeOf(local), changed: true }
    },
    pushTo: async (dir: string, local: string, remote: string) => {
      order.push('push')
      if (local === remote) return git.push(dir, local)
      writes.push(`push in ${dir}`)
      const what = script.push?.[pushes++] ?? 'ok'
      if (what === 'fails') throw new GitError(`git push -u origin ${local}:${remote}`, 'rejected')
      gitCalls.push(`push ${local}:${remote}`)
    },
    push: async (dir: string, branch: string) => {
      writes.push(`push in ${dir}`)
      const what = script.push?.[pushes++] ?? 'ok'
      if (what === 'fails') throw new GitError(`git push -u origin ${branch}`, 'rejected')
      gitCalls.push(`push ${branch}`)
    },
    opensPullRequests: async () => script.noGh !== true,
    findPr: async (_dir: string, pr: { branch: string }) => {
      prBranches.push(`find ${pr.branch}`)
      gitCalls.push('find pr')
      return script.prOpen === true
        ? { number: 5, url: 'https://github.com/owner/pay/pull/5' }
        : null
    },
    createPr: async (
      dir: string,
      pr: { githubRepo: string; base: string; branch: string; title: string; body: string },
    ) => {
      prBranches.push(`create ${pr.branch}`)
      prBodies.push(pr.body)
      prTitles.push(pr.title)
      writes.push(`create pr in ${dir} for ${pr.githubRepo} on ${pr.base}`)
      gitCalls.push('create pr')
      return { number: 9, url: 'https://github.com/owner/pay/pull/9' }
    },
    removeWorktree: async (repo: string, dir: string) => {
      gitCalls.push(repo === '/repo' ? 'remove' : `remove linked ${repo}`)
      if (script.removeFails !== undefined) throw script.removeFails
      rmSync(dir, { recursive: true, force: true })
    },
    fetchBase: async () => {
      order.push('fetch')
      origin = script.fetchTo?.[fetches++] ?? origin
      if (script.fails === 'fetch') throw new GitError('git fetch origin main', 'no network')
    },
    ignoredPaths: async () => [...ignoredNow].sort(),
    removeIgnored: async (_dir: string, paths: string[]) => {
      order.push('remove-ignored')
      removedIgnored.push(...paths)
      ignoredNow = ignoredNow.filter((p) => !paths.includes(p))
    },
    undoUncommitted: async (dir: string, _base: string, only?: string[]) => {
      order.push('undo')
      for (const p of tree.uncommitted)
        if (script.untracked?.includes(p) === true && (only === undefined || only.includes(p))) {
          rmSync(join(dir, p), { force: true })
          deleted.push(p)
        }
      tree.uncommitted = only === undefined ? [] : tree.uncommitted.filter((p) => !only.includes(p))
    },
    fastForward: async () => {
      order.push('ff')
      if (script.fails === 'ff') throw new GitError('git merge --ff-only origin/main', 'diverged')
      headNow = script.moveTo?.head ?? headNow
    },
    commitCount: async () => script.moveTo?.commits ?? 3,
    changedBetween: async () => script.moveTo?.paths ?? ['a.ts'],
    branchExists: async () => script.branchGone !== true,
    addWorktreeOnBranch: async (_repo: string, branch: string, dir: string) => {
      mkdirSync(dir, { recursive: true })
      if (script.recreateFails === true)
        throw new GitError(`git worktree add ${dir} ${branch}`, 'fatal: cannot add')
      gitCalls.push(`add on ${branch}`)
    },
    // The repositories these runs name are not kept by the board: nothing to clone.
    ensureClone: async () => {},
    prepareDetachedWorktree: async (repo: string, base: string, dir: string) => {
      if (script.fails === 'link') throw new GitError(`git -C ${repo} fetch origin ${base}`, 'gone')
      if (script.baseMissing === true && !dir.includes('-linked'))
        throw new GitError(
          `git -C ${repo} fetch origin ${base}`,
          `origin of ${repo} has no branch ${base}: a run starts from origin/${base}, so push a first commit to ${base} on origin, then try again.`,
        )
      mkdirSync(dir, { recursive: true })
      if (script.recreateFails === true && !dir.includes('-linked'))
        throw new GitError(`git worktree add --detach ${dir}`, 'fatal: cannot add')
      gitCalls.push(`linked ${repo} ${base} ${dir}`)
    },
    pruneWorktrees: async () => undefined,
  } as unknown as Git

  const home = mkdtempSync(join(tmpdir(), 'home-'))
  if (script.worktreeGone !== true) mkdirSync(join(home, 'worktrees', RUN.id), { recursive: true })
  const shutdown = new AbortController()
  const cancel = new AbortController()
  const sleeps: number[] = []
  const deps: DeliveryDeps = {
    api,
    git,
    sink: new EventSink(api, join(home, 'events.ndjson'), () => 'token'),
    setToken: () => undefined,
    phases,
    runTests: async (command, _cwd, options) => {
      if (command === script.setupCommand) {
        setupOptions.push({ ...options })
        order.push('setup')
        setupRan = true
        tree.uncommitted = [...(script.afterSetup ?? [])]
        ignoredNow = [...ignoredNow, ...(script.setupIgnores?.[setups] ?? [])]
        const n = setups++
        return { ...runResult, exitCode: script.setupExits?.[n] ?? 0, ...script.setupResults?.[n] }
      } else {
        testSaw.push([...tree.uncommitted])
        ignoredNow = [...ignoredNow, ...(script.testIgnores?.[tests] ?? [])]
        tree.uncommitted = [...tree.uncommitted, ...(script.testWrites?.[tests] ?? [])]
        const own = script.testResults?.[tests]
        tests += 1
        testRuns.push(command)
        testOptions.push({ ...options })
        if (script.stopDuringTests === true) shutdown.abort()
        return { ...runResult, ...own, stopped: shutdown.signal.aborted }
      }
      return runResult
    },
    checkCommand: async (command, worktree, env) => {
      checks.push(command)
      if (script.commandCheck === 'real') return checkTestCommand(command, worktree, env)
      return script.commandCheck === undefined ? null : { message: script.commandCheck.missing }
    },
    config: {
      boardUrl: 'http://b',
      runnerKey: 'k',
      runnerId: 'r',
      claudeBin: 'claude',
      ghBin: 'gh',
      home,
      claimWaitMs: 1,
      retryWaitsMs: script.retryWaitsMs ?? [60_000, 300_000, 900_000],
      heartbeatMs: 1000,
      pauseGraceMs: 1000,
      stopGraceMs: 1000,
      markerPollMs: 50,
      contextCeilingTokens: 150_000,
      boardProjectKey: script.boardProjectKey ?? 'PAY',
      allowUntested: false,
    },
    pauseRequested: () => pauseNow,
    runnerCode: 'start-code',
    signal: cancel.signal,
    shutdown: shutdown.signal,
    sleep: async (ms) => {
      sleeps.push(ms)
      script.onSleep?.(sleeps.length, { cancel, shutdown })
    },
    clock: () => NOW,
  }
  return {
    deps,
    sent,
    artifacts,
    calls,
    order,
    testSaw,
    removedIgnored,
    deleted,
    ignoredNow: () => [...ignoredNow],
    worktree: join(home, 'worktrees', RUN.id),
    gitCalls,
    prBodies,
    prTitles,
    prBranches,
    writes,
    handoffs,
    baseCommits,
    restarts,
    rollovers,
    budgets,
    sleeps,
    home,
    testRuns,
    /** The options of each run of the test command, and of the setup command, in turn. */
    testOptions,
    setupOptions,
    checks,
    changed: () => changedCalls,
    /** The removal log's lines, oldest first. */
    log: (): LogLine[] => {
      try {
        return readFileSync(join(home, LOG_FILE), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as LogLine)
      } catch {
        return []
      }
    },
    of: (type: string) => sent.filter((e) => e.type === type),
    runEnd: () => sent.find((e) => e.type === 'run_end'),
    checkpoints: () =>
      sent.filter((e) => e.type === 'checkpoint').map((e) => e.payload as unknown as Checkpoint),
  }
}

export const checkpoint = (
  stage: Checkpoint['stage'],
  attempt: number,
  phase?: string,
): Checkpoint => ({
  stage,
  attempt,
  phase_id: phase ?? null,
  session: phase === undefined ? null : { id: 's-1', baseline: {}, reported: {} },
  head: 'abc123',
  plan_artifact_id: 'plan-1',
  failing_report_id: null,
})
export const resume = (
  cp: Checkpoint,
  message: string | null,
  allowed: string[] = ['src/retry.ts'],
): Work => ({
  kind: 'resume',
  run: RUN,
  checkpoint: cp,
  message,
  allowed_files: allowed,
})

/** Seeds the plan a resumed run works from, as the board would hand it back. */
export function withPlan(h: ReturnType<typeof harness>) {
  h.artifacts.push({
    id: 'plan-1',
    kind: 'plan',
    phase_id: 'plan-phase',
    body_md: '1. Backoff',
    uri: null,
    data: {
      summary: 's',
      confidence: 'high',
      steps: [{ title: 'b', requirements: ['R1'], files: ['src/retry.ts'] }],
      checks: [],
    },
  })
  return h
}
