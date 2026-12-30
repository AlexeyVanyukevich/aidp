import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database, StartResult } from '../../db/schema.js'
import { normalisePlatforms, type Platform } from '../../shared/platforms.js'
import { latestFailures, type CardFailure } from '../runs/run-failure.repository.js'
import { planToKeepFor } from './plan-history.queries.js'
import {
  readTitleSuggestion,
  type TitleSuggestion,
  type TitleRunFacts,
} from './title-suggestion.js'
import type {
  ApprovalKind,
  ApprovalStatus,
  Block,
  FailureCause,
  RunStatus,
  TaskState,
} from '../../shared/vocabulary.js'

export interface TaskView {
  /** The platforms the task is specific to; empty when it concerns them all. */
  platforms: Platform[]
  id: string
  key: string
  number: number
  title: string
  description_md: string
  state: TaskState
  position: number
  budget_usd: number | null
  /** The project test command the owner chose; null follows the project's default. */
  test_command_id: string | null
  /** What the latest delivery run that started tests with; null when none has. */
  tested_with: string | null
  project: { key: string; name: string; github_repo: string }
  /** Whether Start the project made the task. */
  start: boolean
  /** What became of writing a Start task's commands to the project; null until decided. */
  start_result: StartResult | null
  /** The question the card waits on: open, or expired and blocking it; a batch's count. */
  approval: { id: string; kind: ApprovalKind; status: ApprovalStatus; questions: number } | null
  /** Why a Blocked card is blocked; null in any other state. */
  block: Block | null
  /** Why the latest run, a draft, failed; null otherwise (slice 3 spec, §5). */
  draft_failure: string | null
  /** On a Failed card: why its latest spec or delivery run failed; null in any other state. */
  failure: CardFailure | null
  /** On a Failed card: the run whose accepted plan a Re-run can keep; null when there is none. */
  plan_to_keep: { run: number } | null
  /** The task's latest title run, read for the card; null when there is nothing to show. */
  title_suggestion: TitleSuggestion | null
  /** The task's latest rephrase run, with its suggestion while one is pending; null before any. */
  rephrase: RephraseView | null
  /** Whether the latest delivery run opened a pull request. */
  has_pull_request: boolean
  /** In Ready with no queued delivery run: approved, waiting for Start run. */
  awaiting_start: boolean
  /** In Ready with a queued run that continues a pull request, which Mark done would leave open. */
  continuing_pr: boolean
  /**
   * The task whose run, in this project, holds back this task's queued spec or delivery run: the
   * one that has run longest when several could be named. Null when nothing waits.
   */
  waiting_for: WaitingFor | null
}

export interface RephraseView {
  status: RunStatus
  /** Why the run failed; null while it did not. */
  failure_reason: string | null
  /** The pending suggestion; `stale` when the description has changed since it was written. */
  suggestion: { body_md: string; stale: boolean } | null
}

export interface TaskCard {
  platforms: Platform[]
  id: string
  key: string
  title: string
  state: TaskState
  position: number
  phase: string | null
  attempt: number | null
  models: string[]
  cost_usd: number
  cost_complete: boolean
  pr_url: string | null
  /** An open question, or an expired one, waits on this card. */
  question_waiting: boolean
  /** The cause of the failure of a Failed task's latest run; null in any other state. */
  failure_cause: FailureCause | null
}

/** The task's latest title run, with the suggestion its artifact holds. */
export async function latestTitleRun(
  db: Kysely<Database>,
  taskId: string,
): Promise<(TitleRunFacts & { id: string; artifact_id: string | null }) | undefined> {
  const run = await db
    .selectFrom('runs')
    .select(['id', 'status', 'failure_reason'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'title')
    .orderBy('created_at', 'desc')
    .orderBy('number', 'desc')
    .executeTakeFirst()
  if (run === undefined) return undefined
  const artifact = await db
    .selectFrom('artifacts')
    .select(['id', 'data'])
    .where('run_id', '=', run.id)
    .where('kind', '=', 'title')
    .orderBy('created_at', 'desc')
    .executeTakeFirst()
  const data = artifact?.data as {
    title?: string
    reason?: string
    decision?: string | null
  } | null
  return {
    id: run.id,
    status: run.status,
    failure_reason: run.failure_reason,
    artifact_id: artifact?.id ?? null,
    suggestion:
      data === null || data === undefined || typeof data.title !== 'string'
        ? null
        : { title: data.title, reason: data.reason ?? '', decision: data.decision ?? null },
  }
}

/** The task's latest rephrase run, as the card shows it. */
async function latestRephrase(
  db: Kysely<Database>,
  taskId: string,
  description: string,
): Promise<RephraseView | null> {
  const run = await db
    .selectFrom('runs')
    .select(['status', 'failure_reason', 'base_md', 'suggestion_md', 'suggestion_status'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'rephrase')
    .orderBy('created_at', 'desc')
    .orderBy('number', 'desc')
    .executeTakeFirst()
  if (run === undefined) return null
  return {
    status: run.status,
    failure_reason: run.status === 'failed' ? run.failure_reason : null,
    suggestion:
      run.suggestion_status === 'pending' && run.suggestion_md !== null
        ? { body_md: run.suggestion_md, stale: run.base_md !== description }
        : null,
  }
}

/** The tasks a queued run waits for, and whether any one of their runs ending lets it go. */
export interface WaitingFor {
  keys: string[]
  one_frees: boolean
}

/**
 * Which of the running runs, longest-running first, hold back a queued run of the mode given: the
 * claim's two rules, the limit and at most one run that is not isolated. Null when neither does.
 */
function holders<T extends { isolated: boolean | null }>(
  running: readonly T[],
  limit: number,
  isolated: boolean,
): { named: T[]; oneFrees: boolean } | null {
  const claimable = (others: readonly T[]) =>
    others.length < limit && (isolated || others.every((other) => other.isolated === true))
  if (claimable(running)) return null
  const plain = isolated ? undefined : running.find((other) => other.isolated !== true)
  const named =
    running.length < limit || (running.length === limit && plain !== undefined)
      ? [plain as T]
      : [...running]
  return {
    named,
    oneFrees: named.every((one) => claimable(running.filter((other) => other !== one))),
  }
}

export class TaskRepository {
  constructor(private readonly db: Kysely<Database>) {}

  /** What holds back a queued spec or delivery run by the claim's rules; null when nothing does. */
  private async waitingFor(runId: string, projectId: string): Promise<WaitingFor | null> {
    const project = await this.db
      .selectFrom('projects')
      .select(['key', 'run_limit'])
      .where('id', '=', projectId)
      .executeTakeFirstOrThrow()
    const queued = await this.db
      .selectFrom('runs')
      .select(['kind', 'isolated', 'queued_at'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    if (queued.queued_at === null || (queued.kind !== 'spec' && queued.kind !== 'delivery'))
      return null
    const running = await this.db
      .selectFrom('runs')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .select(['tasks.number', 'runs.isolated'])
      .where('tasks.project_id', '=', projectId)
      .where('runs.status', '=', 'running')
      .where('runs.kind', 'in', ['spec', 'delivery'])
      .orderBy('runs.started_at')
      .orderBy('runs.created_at')
      .execute()
    const isolated = queued.isolated ?? project.run_limit > 1
    const held = holders(running, project.run_limit, isolated)
    if (held === null) return null
    return { keys: held.named.map((r) => `${project.key}-${r.number}`), one_frees: held.oneFrees }
  }

  async get(id: string): Promise<TaskView | undefined> {
    const row = await this.db
      .selectFrom('tasks')
      .innerJoin('projects', 'projects.id', 'tasks.project_id')
      .select([
        'tasks.id',
        'tasks.number',
        'tasks.title',
        'tasks.description_md',
        'tasks.state',
        'tasks.position',
        'tasks.budget_usd',
        'tasks.test_command_id',
        'tasks.platforms',
        'tasks.start',
        'tasks.start_result',
        'tasks.project_id',
        'projects.key as project_key',
        'projects.name as project_name',
        'projects.github_repo',
      ])
      .where('tasks.id', '=', id)
      .executeTakeFirst()
    if (row === undefined) return undefined
    const run = await this.db
      .selectFrom('runs')
      .select(['id', 'kind', 'status', 'block', 'failure_reason'])
      .where('task_id', '=', id)
      .where('kind', 'in', ['spec', 'delivery'])
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const tested = await this.db
      .selectFrom('runs')
      .select('test_command')
      .where('task_id', '=', id)
      .where('kind', '=', 'delivery')
      .where('started_at', 'is not', null)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const approval =
      run === undefined
        ? undefined
        : await this.db
            .selectFrom('approval_requests')
            .select(['id', 'kind', 'status', 'questions'])
            .where('run_id', '=', run.id)
            .where('status', 'in', ['open', 'expired'])
            .orderBy('created_at', 'desc')
            .executeTakeFirst()
    const delivery = await this.db
      .selectFrom('runs')
      .select('pr_number')
      .where('task_id', '=', id)
      .where('kind', '=', 'delivery')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    const queuedRuns =
      row.state === 'ready'
        ? await this.db
            .selectFrom('runs')
            .select(['branch', 'pr_number'])
            .where('task_id', '=', id)
            .where('kind', '=', 'delivery')
            .where('status', '=', 'queued')
            .execute()
        : []
    const title = await latestTitleRun(this.db, id)
    const waiting = run?.status === 'queued' ? await this.waitingFor(run.id, row.project_id) : null
    const kept = row.state === 'failed' ? await planToKeepFor(this.db, id) : undefined
    return {
      id: row.id,
      key: `${row.project_key}-${row.number}`,
      number: row.number,
      title: row.title,
      description_md: row.description_md,
      state: row.state,
      position: row.position,
      budget_usd: row.budget_usd === null ? null : Number(row.budget_usd),
      test_command_id: row.test_command_id,
      platforms: row.platforms,
      start: row.start,
      start_result: row.start_result,
      tested_with: tested?.test_command ?? null,
      project: { key: row.project_key, name: row.project_name, github_repo: row.github_repo },
      approval:
        approval === undefined
          ? null
          : {
              id: approval.id,
              kind: approval.kind,
              status: approval.status,
              questions: approval.kind === 'questions' ? (approval.questions ?? []).length : 1,
            },
      block: row.state === 'blocked' ? (run?.block ?? null) : null,
      draft_failure: run?.kind === 'spec' && run.status === 'failed' ? run.failure_reason : null,
      failure:
        row.state === 'failed' ? ((await latestFailures(this.db, [id])).get(id) ?? null) : null,
      plan_to_keep: kept === undefined ? null : { run: kept.runNumber },
      title_suggestion: readTitleSuggestion(title),
      rephrase: await latestRephrase(this.db, id, row.description_md),
      has_pull_request: delivery?.pr_number != null,
      awaiting_start: row.state === 'ready' && queuedRuns.length === 0,
      continuing_pr: queuedRuns.some((r) => r.branch !== null && r.pr_number !== null),
      waiting_for: waiting,
    }
  }

  async board(projectId: string, projectKey: string): Promise<TaskCard[]> {
    const rows = await this.db
      .selectFrom('tasks')
      .select(['id', 'number', 'title', 'state', 'position', 'platforms'])
      .where('project_id', '=', projectId)
      .orderBy('state')
      .orderBy('position')
      .orderBy('number')
      .execute()
    const waiting = new Set(
      rows.length === 0
        ? []
        : (
            await this.db
              .selectFrom('approval_requests')
              .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
              .select('runs.task_id')
              .where(
                'runs.task_id',
                'in',
                rows.map((row) => row.id),
              )
              .where('approval_requests.status', 'in', ['open', 'expired'])
              .execute()
          ).map((row) => row.task_id),
    )
    const failed = await latestFailures(
      this.db,
      rows.filter((row) => row.state === 'failed').map((row) => row.id),
    )
    return rows.map((row) => ({
      id: row.id,
      key: `${projectKey}-${row.number}`,
      title: row.title,
      state: row.state,
      position: row.position,
      platforms: row.platforms,
      // Filled in by the service from the latest run and the task's events.
      phase: null,
      attempt: null,
      models: [],
      cost_usd: 0,
      cost_complete: true,
      pr_url: null,
      question_waiting: waiting.has(row.id),
      failure_cause: failed.get(row.id)?.cause ?? null,
    }))
  }

  /**
   * Takes the next number from the project row, so two creates never share one. Given a
   * transaction it joins it, so the number and the row commit or roll back with the caller.
   */
  async insert(
    projectId: string,
    input: {
      title: string
      description_md?: string | undefined
      budget_usd?: number | undefined
      platforms?: readonly Platform[] | undefined
      /** Who made the task; null for one the board made with no user's request. */
      createdBy?: string | null | undefined
    },
    within?: Transaction<Database>,
  ): Promise<string> {
    const run = async (trx: Transaction<Database>): Promise<string> => {
      const { number } = await trx
        .updateTable('projects')
        .set((eb) => ({ next_task_number: eb('next_task_number', '+', 1) }))
        .where('id', '=', projectId)
        .returning(sql<number>`next_task_number - 1`.as('number'))
        .executeTakeFirstOrThrow()
      const { last } = await trx
        .selectFrom('tasks')
        .select(sql<number>`coalesce(max(position), 0)`.as('last'))
        .where('project_id', '=', projectId)
        .where('state', '=', 'backlog')
        .executeTakeFirstOrThrow()
      const row = await trx
        .insertInto('tasks')
        .values({
          project_id: projectId,
          number,
          title: input.title,
          description_md: input.description_md ?? '',
          state: 'backlog',
          position: last + 1,
          budget_usd: input.budget_usd ?? null,
          platforms: normalisePlatforms(input.platforms ?? []),
          created_by: input.createdBy ?? null,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return row.id
    }
    return within === undefined ? this.db.transaction().execute(run) : run(within)
  }

  async update(
    id: string,
    fields: {
      title?: string
      description_md?: string
      budget_usd?: number | null
      position?: number
      test_command_id?: string | null
      platforms?: Platform[]
    },
  ): Promise<void> {
    const { platforms, ...rest } = fields
    await this.db
      .updateTable('tasks')
      .set({
        ...rest,
        ...(platforms === undefined ? {} : { platforms: normalisePlatforms(platforms) }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute()
  }

  /**
   * Locks and reads every task of the project, so a concurrent move waits for the renumbering.
   * The project row comes first: `insert` updates it, so a task being created is numbered too.
   */
  async lockForReorder(
    trx: Transaction<Database>,
    projectId: string,
  ): Promise<{ id: string; state: TaskState; position: number; number: number }[]> {
    await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .forNoKeyUpdate()
      .execute()
    return trx
      .selectFrom('tasks')
      .select(['id', 'state', 'position', 'number'])
      .where('project_id', '=', projectId)
      .orderBy('id')
      .forUpdate()
      .execute()
  }

  async setPosition(trx: Transaction<Database>, id: string, position: number): Promise<void> {
    await trx
      .updateTable('tasks')
      .set({ position, updated_at: new Date() })
      .where('id', '=', id)
      .execute()
  }
}
