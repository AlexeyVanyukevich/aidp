import { sql, type Kysely, type Transaction } from 'kysely'
import { claimPaths } from '../projects/project.repository.js'
import { claimableHelp, localHelp, lockClaimant } from '../runners/eligibility.js'
import type { Database } from '../../db/schema.js'
import { lockProjectOfTask } from '../projects/project.repository.js'
import { planToKeepFor } from '../tasks/plan-history.queries.js'
import {
  ideasOf,
  openIdeaIds,
  openProposalIds,
  proposalsOf,
} from '../proposals/proposal.repository.js'
import { mockupHelpFacts, mockupOffered } from '../mockups/mockup.repository.js'
import type { Bus } from '../../shared/bus.js'
import {
  publish,
  publishIdeasUpdated,
  publishIdeasUpdatedForRun,
  publishMockupsUpdated,
  publishMockupsUpdatedForRun,
} from '../../shared/bus.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { newToken } from '../../shared/tokens.js'
import type {
  ApprovalKind,
  Block,
  HelpDecision,
  HelpMode,
  HelpResult,
  HelpStatus,
  HelpSubject,
  QuestionHelpMode,
} from '../../shared/vocabulary.js'
import type { ApprovalOption, BatchQuestion } from './approval-rules.js'
import { withOnBoard } from './help-actions.service.js'
import {
  DECISION_MODES,
  offered,
  recommendableActions,
  specRead,
  ideaFacts,
  mockupFacts,
  stands,
  subjectOf,
  type CardDecision,
  type SubjectFacts,
} from './decision-rules.js'
import {
  checkDecisionResult,
  batchResultOf,
  checkBatchResult,
  checkHelpResult,
  decisionResultOf,
  HELP_LIMITS,
  hasInFlight,
  isCurrent,
  questionOf,
  resultOf,
  suggestRoute,
  type CheckoutRead,
  type DecisionResultInput,
  type DecisionResultMode,
  type HelpResultInput,
} from './help-rules.js'

type Db = Kysely<Database> | Transaction<Database>

export interface HelpView {
  id: string
  approval_id: string | null
  decision: HelpDecision
  subject: HelpSubject | null
  question_index: number | null
  mode: HelpMode
  status: HelpStatus
  result: HelpResult | null
  reason: string | null
  created_at: Date
}

export const TAIL_ONLY_LINE =
  "[the board kept only the last 4,096 characters of this run's test output]"

/**
 * The newest test command of a run, for a pull request help: its flags and the text it kept
 * (R5), or null when the run has none. The text is the event's `output`, or, for an event
 * without one, the line saying only the tail was kept and then `output_tail`.
 */
export async function newestTestCommand(
  db: Kysely<Database> | Transaction<Database>,
  runId: string,
) {
  const event = await db
    .selectFrom('events')
    .select(['target', 'payload'])
    .where('run_id', '=', runId)
    .where('type', '=', 'tool_call')
    .where('agent', '=', 'runner')
    .where('tool', '=', 'test_command')
    .orderBy('ts', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (event === undefined) return null
  const payload = event.payload as Record<string, unknown>
  const pick = <T>(value: unknown, type: string): T | null =>
    typeof value === type ? (value as T) : null
  return {
    command: event.target,
    exit_code: pick<number>(payload.exit_code, 'number'),
    timed_out: pick<boolean>(payload.timed_out, 'boolean'),
    truncated: pick<boolean>(payload.truncated, 'boolean'),
    text:
      typeof payload.output === 'string'
        ? payload.output
        : `${TAIL_ONLY_LINE}\n${typeof payload.output_tail === 'string' ? payload.output_tail : ''}`,
  }
}

/** Where a decision help reads from (R8). */
export type CheckoutSource =
  | { source: 'base' }
  | { source: 'pr_branch'; branch: string }
  | { source: 'pull_request'; branch: string; test_output: string | null }
  | { source: 'paused_run'; run_id: string }

/** The task's own project key and the keys linked to it: where an outside finding may go. */
export async function projectKeysOf(
  db: Kysely<Database> | Transaction<Database>,
  taskId: string,
  helpRunId?: string,
): Promise<{ ownProject: string; linkedProjects: string[] }> {
  const own = await db
    .selectFrom('tasks')
    .innerJoin('projects', 'projects.id', 'tasks.project_id')
    .select(['projects.id', 'projects.key'])
    .where('tasks.id', '=', taskId)
    .executeTakeFirstOrThrow()
  return projectKeysOfProject(db, own, helpRunId)
}

/** The same for a run that belongs to a project: an ideas request or an idea's help. */
export async function projectKeysOfRun(
  db: Kysely<Database> | Transaction<Database>,
  runId: string,
): Promise<{ ownProject: string; linkedProjects: string[] }> {
  const own = await db
    .selectFrom('runs')
    .innerJoin('projects', 'projects.id', 'runs.project_id')
    .select(['projects.id', 'projects.key'])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow()
  return projectKeysOfProject(db, own, runId)
}

async function projectKeysOfProject(
  db: Kysely<Database> | Transaction<Database>,
  own: { id: string; key: string },
  helpRunId?: string,
): Promise<{ ownProject: string; linkedProjects: string[] }> {
  const linked = await db
    .selectFrom('project_links')
    .innerJoin('projects', 'projects.id', 'project_links.linked_project_id')
    .select(['projects.id', 'projects.key'])
    .where('project_links.project_id', '=', own.id)
    .orderBy('projects.key')
    .execute()
  // A help started by a signed-in user offers only the linked projects that user belongs to.
  const starter =
    helpRunId === undefined
      ? undefined
      : await db
          .selectFrom('runs')
          .innerJoin('users', 'users.id', 'runs.started_by')
          .select('users.id')
          .where('runs.id', '=', helpRunId)
          .where('users.is_builtin', '=', false)
          .executeTakeFirst()
  let allowed = linked
  if (starter !== undefined) {
    const mine = await db
      .selectFrom('project_members')
      .select('project_id')
      .where('user_id', '=', starter.id)
      .execute()
    allowed = linked.filter((row) => mine.some((m) => m.project_id === row.id))
  }
  return { ownProject: own.key, linkedProjects: allowed.map((row) => row.key) }
}

/** What a decision help carries beyond a question help: the project, the links and the source. */
export interface DecisionWork {
  repo_path: string | null
  repo_kept: boolean
  github_repo: string
  base_branch: string
  links: {
    key: string
    name: string
    note: string
    repo_path: string | null
    repo_kept: boolean
    github_repo: string
    base_branch: string
  }[]
  checkout: CheckoutSource
}

/** What a claim hands the runner: one help to carry beside its run. */
export interface HelpWork {
  id: string
  mode: HelpMode
  decision: HelpDecision
  subject: HelpSubject | null
  approval_id: string | null
  question_index: number | null
  /** What a decision help works in; null for a question help. */
  decision_work: DecisionWork | null
  /** Server-chosen, so the sweeper can close the phase of a help whose process is lost. */
  phase_id: string
  /** Counts the run's helps, the first being 1. */
  attempt: number
  run: {
    id: string
    number: number
    worktree_path: string | null
    /** Null for the help of an idea, which belongs to a project and its ideas run. */
    task: { id: string; key: string; title: string; budget_usd: number | null } | null
    project: { key: string; name: string }
    /** The ideas run an idea's help is about; null for a task's help. */
    ideas_run: { number: number } | null
    /** The mockup or kits run a mockup help is about, as its test-support tag names it. */
    mockup_help: { key: string; title: string } | null
  }
}

/** The facts the decision rules read for one task, as the database holds them now. */
export async function readSubjectFacts(db: Db, taskId: string): Promise<SubjectFacts> {
  const task = await db
    .selectFrom('tasks')
    .select('state')
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow()
  const run = await db
    .selectFrom('runs')
    .select(['id', 'block', 'checkpoint'])
    .where('task_id', '=', taskId)
    .where('kind', 'in', ['spec', 'delivery'])
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  const delivery = await db
    .selectFrom('runs')
    .select(['id', 'pr_number'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  const queuedContinuing =
    task.state === 'ready'
      ? await db
          .selectFrom('runs')
          .select('id')
          .where('task_id', '=', taskId)
          .where('kind', '=', 'delivery')
          .where('status', '=', 'queued')
          .where('branch', 'is not', null)
          .where('pr_number', 'is not', null)
          .limit(1)
          .executeTakeFirst()
      : undefined
  const specs = await db
    .selectFrom('specs')
    .select(['version', 'status'])
    .where('task_id', '=', taskId)
    .execute()
  const latest = specs.reduce<number | null>(
    (best, spec) => (best === null || spec.version > best ? spec.version : best),
    null,
  )
  const approved = specs
    .filter((spec) => spec.status === 'approved')
    .reduce<number | null>(
      (best, spec) => (best === null || spec.version > best ? spec.version : best),
      null,
    )
  const approval = await db
    .selectFrom('approval_requests')
    .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
    .select('approval_requests.status')
    .where('runs.task_id', '=', taskId)
    .where('approval_requests.status', 'in', ['open', 'expired'])
    // A proposal's request is settled on the Proposals tab; it is no question to help with.
    .where('approval_requests.kind', '!=', 'proposal')
    .orderBy('approval_requests.created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  const openProposals = await openProposalIds(db, taskId)
  const block = (run?.block ?? null) as Block | null
  const kept =
    task.state === 'failed' || task.state === 'review'
      ? await planToKeepFor(db as Kysely<Database>, taskId)
      : undefined
  return {
    taskState: task.state,
    blockCause: block?.cause ?? null,
    blockStage: block?.stage ?? null,
    planToKeep: kept !== undefined,
    checkpoint: run?.checkpoint !== null && run?.checkpoint !== undefined,
    approvalCurrent:
      approval !== undefined &&
      isCurrent({
        status: approval.status,
        taskState: task.state,
        blockCause: block?.cause ?? null,
      }),
    openProposals,
    hasPullRequest: delivery?.pr_number !== null && delivery?.pr_number !== undefined,
    continuingPr: queuedContinuing !== undefined,
    latestSpecVersion: latest,
    approvedSpecVersion: approved,
    latestRunId: run?.id ?? null,
    latestDeliveryRunId: delivery?.id ?? null,
    runBlock: block?.cause ?? null,
  }
}

/**
 * Called in the transaction of every task move and every insert of a spec version, with the
 * task row locked: a queued or running decision help whose subject no longer stands is stopped
 * and its run cancelled; a succeeded one is retired.
 */
export async function settleHelps(
  db: Transaction<Database>,
  taskId: string,
  now: Date,
): Promise<void> {
  const helps = await db
    .selectFrom('helps')
    .innerJoin('runs', 'runs.id', 'helps.run_id')
    .select(['helps.id', 'helps.run_id', 'helps.decision', 'helps.subject', 'helps.status'])
    .where('runs.task_id', '=', taskId)
    .where('helps.decision', '!=', 'question')
    .where('helps.status', 'in', ['queued', 'running', 'succeeded'])
    .where('helps.retired_at', 'is', null)
    .execute()
  if (helps.length === 0) return
  const facts = await readSubjectFacts(db, taskId)
  if (await retireHelps(db, helps, facts, now)) await publish(db, { topic: 'help.updated', taskId })
}

/** The facts of a project's task-less helps: its open ideas, its offered mockups and kits. */
async function projectFacts(db: Db, projectId: string): Promise<SubjectFacts> {
  const mockups = await mockupHelpFacts(db, projectId)
  return {
    ...mockupFacts(mockups.offeredMockups, mockups.kitsRun),
    openProposals: await openIdeaIds(db, projectId),
  }
}

/**
 * The same for a project's idea helps, called in the transaction of every settle of an idea: a
 * help whose idea is no longer open is stopped, or retired when it had succeeded.
 */
export async function settleProjectHelps(
  db: Transaction<Database>,
  projectId: string,
  now: Date,
): Promise<void> {
  const helps = await db
    .selectFrom('helps')
    .innerJoin('runs', 'runs.id', 'helps.run_id')
    .select(['helps.id', 'helps.run_id', 'helps.decision', 'helps.subject', 'helps.status'])
    .where('runs.project_id', '=', projectId)
    .where('helps.decision', 'in', ['proposal', 'mockup'])
    .where('helps.status', 'in', ['queued', 'running', 'succeeded'])
    .where('helps.retired_at', 'is', null)
    .execute()
  if (helps.length === 0) return
  const facts = await projectFacts(db, projectId)
  if (await retireHelps(db, helps, facts, now)) {
    await publishIdeasUpdated(db, projectId)
    await publishMockupsUpdated(db, projectId)
  }
}

async function retireHelps(
  db: Transaction<Database>,
  helps: {
    id: string
    run_id: string
    decision: string
    subject: HelpSubject | null
    status: HelpStatus
  }[],
  facts: SubjectFacts,
  now: Date,
): Promise<boolean> {
  let changed = false
  for (const help of helps) {
    if (stands(help.decision as CardDecision, help.subject as HelpSubject, facts)) continue
    changed = true
    if (help.status === 'succeeded') {
      await db.updateTable('helps').set({ retired_at: now }).where('id', '=', help.id).execute()
      continue
    }
    const stopped = await db
      .updateTable('helps')
      .set({ status: 'stopped', ended_at: now })
      .where('id', '=', help.id)
      .where('status', 'in', ['queued', 'running'])
      .returning('id')
      .executeTakeFirst()
    if (stopped === undefined) {
      // It saved its result while this ran: it is retired like any succeeded help.
      await db.updateTable('helps').set({ retired_at: now }).where('id', '=', help.id).execute()
      continue
    }
    await db
      .updateTable('runs')
      .set({ status: 'cancelled', ended_at: now, queued_at: null })
      .where('id', '=', help.run_id)
      .where('status', 'in', ['queued', 'running'])
      .execute()
  }
  return changed
}

const COLUMNS = [
  'helps.id',
  'helps.approval_id',
  'helps.decision',
  'helps.subject',
  'helps.question_index',
  'helps.mode',
  'helps.status',
  'helps.result',
  'helps.reason',
  'helps.created_at',
] as const

/**
 * Ends a decision help's own run in the transaction that ends the help. A question help's run
 * is its asking run and is left alone: only a run of kind `help` is touched.
 */
export async function endHelpRun(
  trx: Transaction<Database>,
  runId: string,
  status: 'succeeded' | 'failed' | 'cancelled',
  reason: string | null,
  now: Date,
): Promise<void> {
  await trx
    .updateTable('runs')
    .set({
      status,
      ended_at: now,
      queued_at: null,
      ...(status === 'failed' ? { failure_reason: reason } : {}),
    })
    .where('id', '=', runId)
    .where('kind', '=', 'help')
    .where('status', 'in', ['queued', 'running'])
    .execute()
}

/**
 * What the help run's `help_checkout` event says the helper read: the commit, or null, and the
 * files skipped by name, or none.
 */
async function checkoutRead(trx: Transaction<Database>, runId: string): Promise<CheckoutRead> {
  const event = await trx
    .selectFrom('events')
    .select('payload')
    .where('run_id', '=', runId)
    .where('tool', '=', 'help_checkout')
    .orderBy('ts', 'desc')
    .limit(1)
    .executeTakeFirst()
  const commit = event?.payload.commit
  const skipped = event?.payload.skipped
  return {
    commit: typeof commit === 'string' ? commit : null,
    skipped: Array.isArray(skipped) ? skipped.flatMap(skippedFile) : [],
  }
}

/** One well-formed entry of the event's `skipped`, or none. */
function skippedFile(value: unknown): CheckoutRead['skipped'] {
  if (typeof value !== 'object' || value === null) return []
  const { path, skip } = value as { path?: unknown; skip?: unknown }
  return typeof path === 'string' && (skip === 'lockfile' || skip === 'generated')
    ? [{ path, skip }]
    : []
}

const TOKEN_LIFETIME_MS = 4 * 3600_000

/** Marks every queued or running help `stopped`; a running process learns at its next heartbeat. */
export async function stopHelps(
  trx: Transaction<Database> | Kysely<Database>,
  where: { approvalId: string } | { runId: string },
  now: Date,
): Promise<void> {
  let query = trx
    .updateTable('helps')
    .set({ status: 'stopped', ended_at: now })
    .where('status', 'in', ['queued', 'running'])
  query =
    'approvalId' in where
      ? query.where('approval_id', '=', where.approvalId)
      : query.where('run_id', '=', where.runId)
  await query.execute()
}

export class HelpService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly bus: Bus,
    private readonly clock: () => Date,
    /** The machine the server answers for; a claim cannot be made without it. */
    private readonly machineId?: string,
  ) {}

  /** Records a help for a question of a current request and queues it; nothing else moves. */
  async create(
    approvalId: string,
    questionIndex: number | null,
    pressed: Exclude<QuestionHelpMode, 'suggest_all'>,
  ): Promise<HelpView> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('approval_requests')
        .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
        .innerJoin('tasks', 'tasks.id', 'runs.task_id')
        .innerJoin('projects', 'projects.id', 'tasks.project_id')
        .select([
          'approval_requests.id',
          'approval_requests.run_id',
          'approval_requests.kind',
          'approval_requests.question',
          'approval_requests.context_md',
          'approval_requests.options',
          'approval_requests.recommendation',
          'approval_requests.questions',
          'approval_requests.status',
          'tasks.id as task_id',
          'runs.block',
          'tasks.state as task_state',
          'projects.batch_suggest',
        ])
        .where('approval_requests.id', '=', approvalId)
        .forUpdate()
        .executeTakeFirst()
      if (row === undefined) throw new NotFoundError('No such approval request')
      // The join above already locks the project (AIDP-273); this keeps every insert of a help alike.
      await lockProjectOfTask(trx, row.task_id)
      if (row.kind === 'proposal')
        throw new ConflictError('A proposal is settled on the Proposals tab; its help is there', {
          reason: 'not_offered',
        })
      // Review plan is offered on a plan request only.
      if (pressed === 'review_plan' && row.kind !== 'plan')
        throw new ConflictError('Review plan belongs to a plan request', {
          reason: 'not_offered',
        })
      const block = row.block as Block | null
      if (
        !isCurrent({
          status: row.status,
          taskState: row.task_state,
          blockCause: block?.cause ?? null,
        })
      )
        throw new ConflictError(`This request is ${row.status}; reload to see the latest`, {
          status: row.status,
        })
      const asked = questionOf(
        {
          kind: row.kind as ApprovalKind,
          question: row.question,
          context_md: row.context_md,
          options: row.options as ApprovalOption[],
          recommendation: row.recommendation,
          questions: (row.questions ?? null) as BatchQuestion[] | null,
        },
        questionIndex,
      )
      if (asked === null) throw new ValidationError('No such question', { field: 'question_index' })

      const existing = await trx
        .selectFrom('helps')
        .select(COLUMNS)
        .where('approval_id', '=', approvalId)
        .where('status', 'in', ['queued', 'running'])
        .execute()
      // A press of Suggest an answer on a batch may become the one whole-batch help.
      const route =
        pressed === 'suggest'
          ? suggestRoute({
              kind: row.kind as ApprovalKind,
              setting: row.batch_suggest,
              helps: existing,
            })
          : 'one'
      const mode: QuestionHelpMode = route === 'whole' ? 'suggest_all' : pressed
      const index = route === 'whole' ? null : questionIndex
      // A press while the whole-batch help is in flight joins it.
      if (route === 'in_flight')
        return existing.find((help) => help.mode === 'suggest_all') as HelpView
      // A second press while one is in flight starts nothing more. On the whole route nothing
      // matches: suggestRoute gives 'whole' only when no whole-batch help is in flight.
      const busy = existing.find((help) => help.question_index === index && help.mode === mode)
      if (busy !== undefined && hasInFlight(existing, index, mode)) return busy as HelpView

      const created = await trx
        .insertInto('helps')
        .values({
          run_id: row.run_id,
          approval_id: approvalId,
          decision: 'question',
          subject: null,
          question_index: index,
          mode,
          status: 'queued',
          result: null,
          reason: null,
          phase_id: null,
          runner_id: null,
          started_at: null,
          ended_at: null,
          last_heartbeat_at: null,
          created_at: this.clock(),
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'help.queued', taskId: row.task_id })
      await publish(trx, { topic: 'help.updated', taskId: row.task_id })
      return created as HelpView
    })
  }

  /**
   * A task's helps worth showing: for each question and mode, or each decision and mode, the
   * latest help, and the latest succeeded one when the latest is not that. A decision help that
   * is retired, or whose subject no longer stands, is left out.
   */
  async forTask(taskId: string): Promise<HelpView[]> {
    const all = (await this.db
      .selectFrom('helps')
      .innerJoin('runs', 'runs.id', 'helps.run_id')
      .select([...COLUMNS, 'helps.retired_at'])
      .where('runs.task_id', '=', taskId)
      .where('helps.status', '!=', 'stopped')
      .orderBy('helps.created_at', 'desc')
      .execute()) as (HelpView & { retired_at: Date | null })[]
    const facts = all.some((help) => help.decision !== 'question')
      ? await readSubjectFacts(this.db, taskId)
      : null
    const rows = all.filter(
      (help) =>
        help.decision === 'question' ||
        (help.retired_at === null &&
          facts !== null &&
          stands(help.decision as CardDecision, help.subject as HelpSubject, facts)),
    )
    const keep = new Set<string>()
    const seenLatest = new Set<string>()
    const seenDone = new Set<string>()
    for (const help of rows) {
      const key =
        help.decision === 'question'
          ? `${help.approval_id}/${help.question_index ?? ''}/${help.mode}`
          : `${help.decision}/${help.mode}`
      if (!seenLatest.has(key)) {
        seenLatest.add(key)
        keep.add(help.id)
      }
      if (help.status === 'succeeded' && !seenDone.has(key)) {
        seenDone.add(key)
        keep.add(help.id)
      }
    }
    const shown = rows
      .filter((help) => keep.has(help.id))
      .map(({ retired_at: _retired, ...help }) => help)
    // A Failed card's Re-run note may be filled from the pull request review of its latest
    // delivery run, retired or not: the newest one of the new shape is listed for that.
    if (facts?.taskState === 'failed' && facts.latestDeliveryRunId !== null) {
      const latestRun = facts.latestDeliveryRunId
      const review = all.find(
        (help) =>
          help.decision === 'pull_request' &&
          help.status === 'succeeded' &&
          (help.subject as { pr_run_id?: string } | null)?.pr_run_id === latestRun &&
          help.result?.mode === 'code_review' &&
          typeof help.result.blockers === 'number',
      )
      if (review !== undefined && !shown.some((help) => help.id === review.id)) {
        const { retired_at: _retired, ...help } = review
        shown.push(help)
      }
    }
    return withOnBoard(this.db, (await projectKeysOf(this.db, taskId)).ownProject, shown)
  }

  /**
   * A project's idea helps worth showing: for each idea, the latest help, and the latest
   * succeeded one when the latest is not that. A help that is retired, or whose idea is no
   * longer open, is left out.
   */
  async forProject(
    projectId: string,
    ownProject: string,
    decision: 'proposal' | 'mockup' = 'proposal',
  ): Promise<HelpView[]> {
    const all = (await this.db
      .selectFrom('helps')
      .innerJoin('runs', 'runs.id', 'helps.run_id')
      .select([...COLUMNS, 'helps.retired_at'])
      .where('runs.project_id', '=', projectId)
      .where('helps.decision', '=', decision)
      .where('helps.status', '!=', 'stopped')
      .orderBy('helps.created_at', 'desc')
      .execute()) as (HelpView & { retired_at: Date | null })[]
    if (all.length === 0) return []
    const facts = await projectFacts(this.db, projectId)
    const rows = all.filter(
      (help) => help.retired_at === null && stands(decision, help.subject as HelpSubject, facts),
    )
    const keep = new Set<string>()
    const seenLatest = new Set<string>()
    const seenDone = new Set<string>()
    for (const help of rows) {
      const subject = help.subject as Record<string, string> | null
      const key = `${subject?.proposal_id ?? subject?.mockup_id ?? subject?.kits_run ?? ''}/${help.mode}`
      if (!seenLatest.has(key)) {
        seenLatest.add(key)
        keep.add(help.id)
      }
      if (help.status === 'succeeded' && !seenDone.has(key)) {
        seenDone.add(key)
        keep.add(help.id)
      }
    }
    const shown = rows
      .filter((help) => keep.has(help.id))
      .map(({ retired_at: _retired, ...help }) => help)
    return withOnBoard(this.db, ownProject, shown)
  }

  /**
   * Asks for a decision help (R4): with the task row locked, checks the decision is offered,
   * then queues a help run and its help. A second press while one is in flight answers with it.
   */
  async createForDecision(
    taskId: string,
    decision: string,
    mode: string,
    proposalId?: string,
    startedBy: string | null = null,
  ): Promise<HelpView> {
    if (!(decision in DECISION_MODES) || decision === 'question')
      throw new ValidationError('Unknown decision', { field: 'decision' })
    const known = decision as CardDecision
    const modes: readonly string[] = DECISION_MODES[known]
    if (!modes.includes(mode)) throw new ValidationError('Unknown mode', { field: 'mode' })
    if (known === 'proposal' && proposalId === undefined)
      throw new ValidationError('proposal_id is required for a proposal', { field: 'proposal_id' })
    if (known !== 'proposal' && proposalId !== undefined)
      throw new ValidationError('proposal_id belongs to the proposal decision only', {
        field: 'proposal_id',
      })
    return this.db.transaction().execute(async (trx) => {
      const task = await trx
        .selectFrom('tasks')
        .select('state')
        .where('id', '=', taskId)
        .forUpdate()
        .executeTakeFirst()
      if (task === undefined) throw new NotFoundError('No such task')
      await lockProjectOfTask(trx, taskId)
      const facts = await readSubjectFacts(trx, taskId)
      if (
        !offered(known, facts) ||
        (known === 'proposal' && !facts.openProposals.includes(proposalId ?? ''))
      )
        throw new ConflictError(`Help with ${decision.replaceAll('_', ' ')} is not offered now`, {
          reason: 'not_offered',
          state: task.state,
        })
      const busy = await trx
        .selectFrom('helps')
        .innerJoin('runs', 'runs.id', 'helps.run_id')
        .select(COLUMNS)
        .where('runs.task_id', '=', taskId)
        .where('helps.decision', '=', known)
        .where('helps.mode', '=', mode as HelpMode)
        .where('helps.status', 'in', ['queued', 'running'])
        .$if(known === 'proposal', (qb) =>
          qb.where(sql<boolean>`helps.subject->>'proposal_id' = ${proposalId ?? ''}`),
        )
        .executeTakeFirst()
      if (busy !== undefined) return busy as HelpView
      const last = await trx
        .selectFrom('runs')
        .select((eb) => eb.fn.max('number').as('n'))
        .where('task_id', '=', taskId)
        .where('kind', '=', 'help')
        .executeTakeFirst()
      const run = await trx
        .insertInto('runs')
        .values({
          task_id: taskId,
          kind: 'help',
          number: (last?.n ?? 0) + 1,
          status: 'queued',
          queued_at: null,
          started_by: startedBy,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const created = await trx
        .insertInto('helps')
        .values({
          run_id: run.id,
          approval_id: null,
          decision: known,
          subject: JSON.stringify(subjectOf(known, facts, proposalId)),
          question_index: null,
          mode: mode as HelpMode,
          status: 'queued',
          result: null,
          reason: null,
          phase_id: null,
          runner_id: null,
          started_at: null,
          ended_at: null,
          last_heartbeat_at: null,
          created_at: this.clock(),
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'help.queued', taskId })
      await publish(trx, { topic: 'help.updated', taskId })
      return created as HelpView
    })
  }

  /**
   * Asks for help with an idea: the idea's row is locked, then its project, then a help run of
   * the project and its help are queued. A second press while one is in flight answers with it.
   * An unknown, settled or foreign idea is not offered.
   */
  async createForIdea(
    projectId: string,
    proposalId: string,
    mode: string,
    startedBy: string | null = null,
  ): Promise<HelpView> {
    const modes: readonly string[] = DECISION_MODES.proposal
    if (!modes.includes(mode)) throw new ValidationError('Unknown mode', { field: 'mode' })
    return this.db.transaction().execute(async (trx) => {
      const idea = await trx
        .selectFrom('proposals')
        .innerJoin('runs', 'runs.id', 'proposals.run_id')
        .select(['proposals.id', 'proposals.outcome'])
        .where('proposals.id', '=', proposalId)
        .where('runs.project_id', '=', projectId)
        .where('runs.kind', '=', 'ideas')
        .executeTakeFirst()
      const notOffered = () =>
        new ConflictError('Help with this idea is not offered now', { reason: 'not_offered' })
      if (idea === undefined || idea.outcome !== null) throw notOffered()
      await trx
        .selectFrom('proposals')
        .select('id')
        .where('id', '=', proposalId)
        .forUpdate()
        .execute()
      await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .forNoKeyUpdate()
        .execute()
      const facts = ideaFacts(await openIdeaIds(trx, projectId))
      if (!offered('proposal', facts) || !facts.openProposals.includes(proposalId))
        throw notOffered()
      const busy = await trx
        .selectFrom('helps')
        .innerJoin('runs', 'runs.id', 'helps.run_id')
        .select(COLUMNS)
        .where('runs.project_id', '=', projectId)
        .where('helps.decision', '=', 'proposal')
        .where('helps.mode', '=', mode as HelpMode)
        .where('helps.status', 'in', ['queued', 'running'])
        .where(sql<boolean>`helps.subject->>'proposal_id' = ${proposalId}`)
        .executeTakeFirst()
      if (busy !== undefined) return busy as HelpView
      const last = await trx
        .selectFrom('runs')
        .select((eb) => eb.fn.max('number').as('n'))
        .where('project_id', '=', projectId)
        .where('kind', '=', 'help')
        .executeTakeFirst()
      const run = await trx
        .insertInto('runs')
        .values({
          task_id: null,
          project_id: projectId,
          kind: 'help',
          number: (last?.n ?? 0) + 1,
          status: 'queued',
          queued_at: null,
          started_by: startedBy,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const created = await trx
        .insertInto('helps')
        .values({
          run_id: run.id,
          approval_id: null,
          decision: 'proposal',
          subject: JSON.stringify(subjectOf('proposal', facts, proposalId)),
          question_index: null,
          mode: mode as HelpMode,
          status: 'queued',
          result: null,
          reason: null,
          phase_id: null,
          runner_id: null,
          started_at: null,
          ended_at: null,
          last_heartbeat_at: null,
          created_at: this.clock(),
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'help.queued', taskId: null })
      await publishIdeasUpdated(trx, projectId)
      return created as HelpView
    })
  }

  /**
   * Asks for help with a mockup (`number`) or with the newest kits run (`kits`): the project is
   * locked, the decision must be offered, and a help run of the project and its help are queued.
   * A second press while one is in flight answers with it.
   */
  async createForMockup(
    projectId: string,
    target: { mockupNumber: number } | { kits: number },
    mode: string,
    startedBy: string | null = null,
  ): Promise<HelpView> {
    const modes: readonly string[] = DECISION_MODES.mockup
    if (!modes.includes(mode)) throw new ValidationError('Unknown mode', { field: 'mode' })
    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .forNoKeyUpdate()
        .execute()
      const notOffered = () =>
        new ConflictError('Help with this mockup is not offered now', { reason: 'not_offered' })
      const facts = await projectFacts(trx, projectId)
      let subject: { mockup_id: string } | { kits_run: string }
      if ('mockupNumber' in target) {
        const mockup = await trx
          .selectFrom('mockups')
          .select('id')
          .where('project_id', '=', projectId)
          .where('number', '=', target.mockupNumber)
          .executeTakeFirst()
        if (mockup === undefined) throw new NotFoundError(`No Mockup ${target.mockupNumber}`)
        subject = { mockup_id: mockup.id }
        if (!(facts.offeredMockups ?? []).includes(mockup.id)) throw notOffered()
      } else {
        const run = await trx
          .selectFrom('runs')
          .select('id')
          .where('project_id', '=', projectId)
          .where('kind', '=', 'mockup')
          .where('mockup_request', '=', 'kits')
          .where('number', '=', target.kits)
          .executeTakeFirst()
        if (run === undefined) throw new NotFoundError(`No kit request ${target.kits}`)
        subject = { kits_run: run.id }
        if (facts.kitsRun !== run.id) throw notOffered()
      }
      if (!offered('mockup', facts)) throw notOffered()
      const subjectKey = 'mockup_id' in subject ? 'mockup_id' : 'kits_run'
      const busy = await trx
        .selectFrom('helps')
        .innerJoin('runs', 'runs.id', 'helps.run_id')
        .select(COLUMNS)
        .where('runs.project_id', '=', projectId)
        .where('helps.decision', '=', 'mockup')
        .where('helps.mode', '=', mode as HelpMode)
        .where('helps.status', 'in', ['queued', 'running'])
        .where(
          sql<boolean>`helps.subject->>${sql.lit(subjectKey)} = ${Object.values(subject)[0] ?? ''}`,
        )
        .executeTakeFirst()
      if (busy !== undefined) return busy as HelpView
      const last = await trx
        .selectFrom('runs')
        .select((eb) => eb.fn.max('number').as('n'))
        .where('project_id', '=', projectId)
        .where('kind', '=', 'help')
        .executeTakeFirst()
      const run = await trx
        .insertInto('runs')
        .values({
          task_id: null,
          project_id: projectId,
          kind: 'help',
          number: (last?.n ?? 0) + 1,
          status: 'queued',
          queued_at: null,
          started_by: startedBy,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const created = await trx
        .insertInto('helps')
        .values({
          run_id: run.id,
          approval_id: null,
          decision: 'mockup',
          subject: JSON.stringify(subject),
          question_index: null,
          mode: mode as HelpMode,
          status: 'queued',
          result: null,
          reason: null,
          phase_id: null,
          runner_id: null,
          started_at: null,
          ended_at: null,
          last_heartbeat_at: null,
          created_at: this.clock(),
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'help.queued', taskId: null })
      await publishMockupsUpdated(trx, projectId)
      return created as HelpView
    })
  }

  /** Takes the oldest queued help, waiting up to `waitMs` for one. */
  async claim(runnerId: string, waitMs: number, registered = false): Promise<HelpWork | null> {
    const first = await this.tryClaim(runnerId, registered)
    if (first !== null || waitMs === 0) return first
    await this.bus.next('help.queued', waitMs)
    return this.tryClaim(runnerId, registered)
  }

  private async tryClaim(runnerId: string, registered: boolean): Promise<HelpWork | null> {
    return this.db.transaction().execute(async (trx) => {
      const claimant = registered ? await lockClaimant(trx, runnerId) : undefined
      if (claimant === null) return null
      const help = await trx
        .selectFrom('helps')
        .where(claimant === undefined ? localHelp(runnerId) : claimableHelp(claimant))
        .select(['id', 'run_id', 'approval_id', 'question_index', 'mode', 'decision', 'subject'])
        .where('status', '=', 'queued')
        .orderBy('created_at')
        .limit(1)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst()
      if (help === undefined) return null
      const now = this.clock()
      const phaseId = crypto.randomUUID()
      await trx
        .updateTable('helps')
        .set({
          status: 'running',
          runner_id: runnerId,
          phase_id: phaseId,
          started_at: now,
          last_heartbeat_at: now,
        })
        .where('id', '=', help.id)
        .execute()
      const earlier = await trx
        .selectFrom('helps')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('run_id', '=', help.run_id)
        .where('status', '!=', 'queued')
        .executeTakeFirstOrThrow()
      const row = await trx
        .selectFrom('runs')
        .leftJoin('tasks', 'tasks.id', 'runs.task_id')
        .innerJoin('projects', (join) =>
          join.on(sql<boolean>`projects.id = coalesce(tasks.project_id, runs.project_id)`),
        )
        .select([
          'runs.id',
          'runs.number',
          'runs.worktree_path',
          'tasks.id as task_id',
          'tasks.number as task_number',
          'tasks.title',
          'tasks.budget_usd',
          'projects.key',
          'projects.name as project_name',
          'projects.id as project_id',
          'projects.github_repo',
          'projects.base_branch',
        ])
        .where('runs.id', '=', help.run_id)
        .executeTakeFirstOrThrow()
      if (row.task_id === null) {
        await publishIdeasUpdated(trx, row.project_id)
        await publishMockupsUpdated(trx, row.project_id)
      } else await publish(trx, { topic: 'help.updated', taskId: row.task_id })
      // An idea's help has no task: its checkouts are named for its project.
      const taskKey = row.task_id === null ? row.key : `${row.key}-${row.task_number}`
      const ideasRun =
        row.task_id === null && help.subject !== null && 'proposal_id' in help.subject
          ? await trx
              .selectFrom('proposals')
              .innerJoin('runs', 'runs.id', 'proposals.run_id')
              .select('runs.number')
              .where('proposals.id', '=', help.subject.proposal_id)
              .executeTakeFirst()
          : undefined
      let mockupHelp: { key: string; title: string } | null = null
      if (help.subject !== null && 'mockup_id' in help.subject) {
        const mockup = await trx
          .selectFrom('mockups')
          .select(['number', 'title'])
          .where('id', '=', help.subject.mockup_id)
          .executeTakeFirst()
        if (mockup !== undefined)
          mockupHelp = { key: `${row.key}-M${mockup.number}`, title: mockup.title }
      } else if (help.subject !== null && 'kits_run' in help.subject) {
        mockupHelp = { key: `${row.key}-kits`, title: row.project_name }
      }
      const decisionWork =
        help.decision === 'question'
          ? null
          : await this.decisionWork(trx, {
              taskId: row.task_id,
              taskKey,
              key: row.key,
              projectId: row.project_id,
              githubRepo: row.github_repo,
              baseBranch: row.base_branch,
              subject: help.subject,
            })
      return {
        id: help.id,
        mode: help.mode,
        decision: help.decision,
        subject: help.subject,
        decision_work: decisionWork,
        approval_id: help.approval_id,
        question_index: help.question_index,
        phase_id: phaseId,
        attempt: Number(earlier.n),
        run: {
          id: row.id,
          number: row.number,
          worktree_path: row.worktree_path,
          task:
            row.task_id === null
              ? null
              : {
                  id: row.task_id,
                  key: `${row.key}-${row.task_number}`,
                  title: row.title ?? '',
                  budget_usd: row.budget_usd === null ? null : Number(row.budget_usd),
                },
          project: { key: row.key, name: row.project_name },
          ideas_run: ideasRun === undefined ? null : { number: ideasRun.number },
          mockup_help: mockupHelp,
        },
      }
    })
  }

  /** The project, the links and the checkout source a decision help works from (R8). */
  private async decisionWork(
    trx: Transaction<Database>,
    from: {
      taskId: string | null
      taskKey: string
      key: string
      projectId: string
      githubRepo: string
      baseBranch: string
      subject: HelpSubject | null
    },
  ): Promise<DecisionWork> {
    if (this.machineId === undefined) throw new Error('A decision help is claimed for a machine')
    const linkRows = await trx
      .selectFrom('project_links')
      .innerJoin('projects', 'projects.id', 'project_links.linked_project_id')
      .select([
        'projects.key',
        'projects.name',
        'project_links.note',
        'projects.github_repo',
        'projects.base_branch',
      ])
      .where('project_links.project_id', '=', from.projectId)
      .orderBy('projects.key')
      .execute()
    const own = await claimPaths(trx, this.machineId, [from.key, ...linkRows.map((l) => l.key)])
    const links = linkRows.map((link) => ({ ...link, ...own(link.key) }))
    let checkout: CheckoutSource = { source: 'base' }
    const subject = from.subject
    if (subject !== null && 'run_id' in subject) {
      if (subject.task_state === 'blocked')
        checkout = { source: 'paused_run', run_id: subject.run_id }
    } else if (subject !== null && 'pr_run_id' in subject) {
      const run = await trx
        .selectFrom('runs')
        .select(['number', 'branch'])
        .where('id', '=', subject.pr_run_id)
        .executeTakeFirst()
      if (run !== undefined)
        checkout = {
          source: 'pull_request',
          branch: run.branch ?? `board/${from.taskKey}-r${run.number}`,
          test_output: (await newestTestCommand(trx, subject.pr_run_id))?.text ?? null,
        }
    } else if (subject !== null && 'delivery_run_id' in subject) {
      if (subject.task_state === 'review' && subject.delivery_run_id !== null) {
        const run = await trx
          .selectFrom('runs')
          .select(['number', 'branch'])
          .where('id', '=', subject.delivery_run_id)
          .executeTakeFirst()
        if (run !== undefined)
          checkout = {
            source: 'pr_branch',
            branch: run.branch ?? `board/${from.taskKey}-r${run.number}`,
          }
      }
    }
    return {
      ...own(from.key),
      github_repo: from.githubRepo,
      base_branch: from.baseBranch,
      links,
      checkout,
    }
  }

  /** Which of these run ids are help runs that have ended: their leftovers can be removed. */
  async ended(runIds: string[], holder?: string): Promise<string[]> {
    if (runIds.length === 0) return []
    const rows = await this.db
      .selectFrom('runs')
      .select('id')
      .$if(holder !== undefined, (query) =>
        query.where('id', 'in', (eb) =>
          eb.selectFrom('helps').select('run_id').where('runner_id', '=', holder!),
        ),
      )
      .where('id', 'in', runIds)
      .where('kind', '=', 'help')
      .where('status', 'in', ['succeeded', 'failed', 'cancelled'])
      .execute()
    return rows.map((row) => row.id)
  }

  /**
   * Records liveness of the helps a runner carries, and names those to end: stopped, failed, or
   * not its own. A help that saved its result is not told to stop; its process ends itself.
   */
  async heartbeat(runnerId: string, helpIds: string[]): Promise<{ stop: string[] }> {
    if (helpIds.length === 0) return { stop: [] }
    await this.db
      .updateTable('helps')
      .set({ last_heartbeat_at: this.clock() })
      .where('id', 'in', helpIds)
      .where('runner_id', '=', runnerId)
      .where('status', '=', 'running')
      .execute()
    const rows = await this.db
      .selectFrom('helps')
      .select(['id', 'status', 'runner_id'])
      .where('id', 'in', helpIds)
      .execute()
    const known = new Map(rows.map((row) => [row.id, row]))
    return {
      stop: helpIds.filter((id) => {
        const row = known.get(id)
        if (row === undefined || row.runner_id !== runnerId) return true
        return row.status === 'stopped' || row.status === 'failed' || row.status === 'queued'
      }),
    }
  }

  /** A token limited to the asking run and to the helper's tools. */
  async issueToken(helpId: string): Promise<{ token: string }> {
    const help = await this.db
      .selectFrom('helps')
      .select(['run_id', 'status'])
      .where('id', '=', helpId)
      .executeTakeFirst()
    if (help?.status !== 'running')
      throw new ConflictError('Tokens are issued only for a running help')
    const { token, hash } = newToken()
    await this.db
      .insertInto('run_tokens')
      .values({
        run_id: help.run_id,
        help_id: helpId,
        token_hash: hash,
        expires_at: new Date(this.clock().getTime() + TOKEN_LIFETIME_MS),
      })
      .execute()
    return { token }
  }

  /** The runner's word that the process ended without a result. Saved or stopped helps stay. */
  async fail(helpId: string, reason: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const help = await trx
        .updateTable('helps')
        .set({
          status: 'failed',
          reason: reason.slice(0, HELP_LIMITS.reason),
          ended_at: this.clock(),
        })
        .where('id', '=', helpId)
        .where('status', 'in', ['queued', 'running'])
        .returning(['run_id', 'phase_id'])
        .executeTakeFirst()
      if (help === undefined) return
      if (help.phase_id !== null)
        await trx
          .updateTable('phases')
          .set({ status: 'failed', interrupted: true, ended_at: this.clock() })
          .where('id', '=', help.phase_id)
          .where('status', 'in', ['running', 'paused'])
          .execute()
      await endHelpRun(
        trx,
        help.run_id,
        'failed',
        reason.slice(0, HELP_LIMITS.reason),
        this.clock(),
      )
      await this.announce(trx, help.run_id)
    })
  }

  /**
   * A runner that moved to new code gives back a help it claimed and did not start: it is
   * queued again, for any daemon to claim. A help already stopped, failed or saved stays.
   */
  async release(helpId: string, runnerId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const help = await trx
        .updateTable('helps')
        .set({
          status: 'queued',
          runner_id: null,
          phase_id: null,
          started_at: null,
          last_heartbeat_at: null,
        })
        .where('id', '=', helpId)
        .where('status', '=', 'running')
        .where('runner_id', '=', runnerId)
        .returning('run_id')
        .executeTakeFirst()
      if (help === undefined) return
      const run = await trx
        .selectFrom('runs')
        .select('task_id')
        .where('id', '=', help.run_id)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'help.queued', taskId: run.task_id })
      await this.announce(trx, help.run_id)
    })
  }

  /** The helper's save. Refused for a help that is not running, and for an invalid result. */
  async save(
    helpId: string,
    input: HelpResultInput & DecisionResultInput,
  ): Promise<{ ok: true } | { error: string }> {
    return this.db.transaction().execute(async (trx) => {
      const own = await trx
        .selectFrom('helps')
        .innerJoin('runs', 'runs.id', 'helps.run_id')
        .select([
          'helps.id',
          'helps.run_id',
          'helps.status',
          'helps.mode',
          'helps.decision',
          'helps.subject',
          'runs.task_id',
        ])
        .where('helps.id', '=', helpId)
        .forUpdate('helps')
        .executeTakeFirst()
      if (own === undefined) return { error: 'No such help.' }
      if (own.decision !== 'question') return this.saveDecision(trx, own, input)
      const help = await trx
        .selectFrom('helps')
        .innerJoin('approval_requests', 'approval_requests.id', 'helps.approval_id')
        .select([
          'helps.id',
          'helps.run_id',
          'helps.status',
          'helps.mode',
          'helps.question_index',
          'approval_requests.kind',
          'approval_requests.question',
          'approval_requests.context_md',
          'approval_requests.options',
          'approval_requests.recommendation',
          'approval_requests.questions',
        ])
        .where('helps.id', '=', helpId)
        .forUpdate('helps')
        .executeTakeFirst()
      if (help === undefined) return { error: 'No such help.' }
      if (help.status !== 'running')
        return { error: `This help is ${help.status}; nothing was saved. End your turn now.` }
      const asked = questionOf(
        {
          kind: help.kind as ApprovalKind,
          question: help.question,
          context_md: help.context_md,
          options: help.options as ApprovalOption[],
          recommendation: help.recommendation,
          questions: (help.questions ?? null) as BatchQuestion[] | null,
        },
        help.question_index,
      )
      const mode = help.mode as QuestionHelpMode
      const batch = (help.questions ?? []) as BatchQuestion[]
      if (mode === 'review_plan') {
        const planFindings = checkDecisionResult('review_plan', input, {
          recommendable: [],
          checkedAgainst: 'approved_spec',
          ...(await projectKeysOf(trx, own.task_id as string, help.run_id)),
        })
        if (planFindings.length > 0)
          return {
            error: [
              'The result was not saved:',
              ...planFindings.map((f) => `- ${f.field}: ${f.code.replaceAll('_', ' ')}`),
            ].join('\n'),
          }
        await trx
          .updateTable('helps')
          .set({
            status: 'succeeded',
            result: JSON.stringify(decisionResultOf('review_plan', input)),
            ended_at: this.clock(),
          })
          .where('id', '=', helpId)
          .execute()
        await endHelpRun(trx, help.run_id, 'succeeded', null, this.clock())
        await this.announce(trx, help.run_id)
        return { ok: true as const }
      }
      const findings =
        mode === 'suggest_all'
          ? checkBatchResult(batch, input)
          : checkHelpResult(mode, asked?.options ?? [], input, help.kind as ApprovalKind)
      if (findings.length > 0)
        return {
          error: [
            'The result was not saved:',
            ...findings.map((f) => `- ${f.field}: ${f.code.replaceAll('_', ' ')}`),
          ].join('\n'),
        }
      await trx
        .updateTable('helps')
        .set({
          status: 'succeeded',
          result: JSON.stringify(
            mode === 'suggest_all' ? batchResultOf(batch, input) : resultOf(mode, input),
          ),
          ended_at: this.clock(),
        })
        .where('id', '=', helpId)
        .execute()
      await endHelpRun(trx, help.run_id, 'succeeded', null, this.clock())
      await this.announce(trx, help.run_id)
      return { ok: true as const }
    })
  }

  /**
   * A decision help's save. `stands` is checked before the status: a subject that no longer
   * stands saves nothing, and stops a help that is still running.
   */
  private async saveDecision(
    trx: Transaction<Database>,
    help: {
      id: string
      run_id: string
      status: HelpStatus
      mode: HelpMode
      decision: HelpDecision
      subject: HelpSubject | null
      task_id: string | null
    },
    input: DecisionResultInput,
  ): Promise<{ ok: true } | { error: string }> {
    const projectId =
      help.task_id === null
        ? (
            await trx
              .selectFrom('runs')
              .select('project_id')
              .where('id', '=', help.run_id)
              .executeTakeFirstOrThrow()
          ).project_id
        : null
    const facts =
      help.task_id === null
        ? projectId === null
          ? ideaFacts([])
          : await projectFacts(trx, projectId)
        : await readSubjectFacts(trx, help.task_id)
    const now = this.clock()
    if (help.subject === null || !stands(help.decision as CardDecision, help.subject, facts)) {
      if (help.status === 'running') {
        await trx
          .updateTable('helps')
          .set({ status: 'stopped', ended_at: now })
          .where('id', '=', help.id)
          .execute()
        await endHelpRun(trx, help.run_id, 'cancelled', null, now)
        await this.announce(trx, help.run_id)
      }
      return { error: 'This decision is no longer offered; nothing was saved. End your turn now.' }
    }
    if (help.status !== 'running')
      return { error: `This help is ${help.status}; nothing was saved. End your turn now.` }
    const mode = help.mode as DecisionResultMode
    const subject = help.subject
    const views =
      mode === 'advise' && 'proposal_id' in subject
        ? help.task_id === null
          ? projectId === null
            ? []
            : await ideasOf(trx, projectId)
          : await proposalsOf(trx, help.task_id)
        : []
    const proposal =
      mode === 'advise' && 'proposal_id' in subject
        ? views.find((view) => view.id === subject.proposal_id)
        : undefined
    const findings = checkDecisionResult(mode, input, {
      planToKeep: facts.planToKeep,
      recommendable: recommendableActions(facts),
      checkedAgainst: specRead(facts).checkedAgainst,
      ...(help.task_id === null
        ? await projectKeysOfRun(trx, help.run_id)
        : await projectKeysOf(trx, help.task_id, help.run_id)),
      ...(proposal === undefined ? {} : { offeredVariants: proposal.offered }),
      ...(mode === 'advise' && ('mockup_id' in subject || 'kits_run' in subject)
        ? { offeredVariants: await mockupOffered(trx, subject) }
        : {}),
    })
    if (findings.length > 0)
      return {
        error: [
          'The result was not saved:',
          ...findings.map((f) => `- ${f.field}: ${f.code.replaceAll('_', ' ')}`),
        ].join('\n'),
      }
    await trx
      .updateTable('helps')
      .set({
        status: 'succeeded',
        result: JSON.stringify(
          decisionResultOf(
            mode,
            input,
            mode === 'code_review' ? await checkoutRead(trx, help.run_id) : undefined,
          ),
        ),
        ended_at: now,
      })
      .where('id', '=', help.id)
      .execute()
    await endHelpRun(trx, help.run_id, 'succeeded', null, now)
    await this.announce(trx, help.run_id)
    return { ok: true as const }
  }

  private async announce(trx: Transaction<Database>, runId: string): Promise<void> {
    const run = await trx
      .selectFrom('runs')
      .select('task_id')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    if (run.task_id === null) {
      await publishIdeasUpdatedForRun(trx, runId)
      await publishMockupsUpdatedForRun(trx, runId)
    } else await publish(trx, { topic: 'help.updated', taskId: run.task_id })
  }
}
