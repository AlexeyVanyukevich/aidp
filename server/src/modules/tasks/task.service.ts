import type { Kysely, Transaction } from 'kysely'
import { endRunWithFailure, plainFailure } from '../runs/run-failure.repository.js'
import type { Database } from '../../db/schema.js'
import { publish } from '../../shared/bus.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { hostOs, type HostOs, type Platform } from '../../shared/platforms.js'
import type { TaskState } from '../../shared/vocabulary.js'
import type { CostService } from '../costs/cost.service.js'
import type { ProjectRepository, ProjectView } from '../projects/project.repository.js'
import type { RunRepository } from '../runs/run.repository.js'
import { readPullRequest, settleStartResult } from '../projects/start-result.js'
import { localRunnerWait, runnerWait, type RunnerWait } from '../runners/waiting.js'
import type { Github } from '../github/resolver.js'
import { moveTask } from './task.moves.js'
import { renumber } from './task.reorder.js'
import type { TaskCard, TaskRepository, TaskView } from './task.repository.js'

/** Where the description and the title may change: before a draft, and between drafts (slice 3 spec, §8). */
export const DESCRIBABLE: readonly TaskState[] = ['backlog', 'spec_review']

/**
 * Mark done on a Ready card ends its queued delivery runs, so no runner claims one. A queued run
 * that continues a pull request is refused: the card would be Done with that pull request open.
 */
async function cancelQueuedRuns(trx: Transaction<Database>, taskId: string, now: Date) {
  const task = await trx
    .selectFrom('tasks')
    .select('state')
    .where('id', '=', taskId)
    .forUpdate()
    .executeTakeFirstOrThrow()
  // A card that is no longer Ready is refused by the move, with its usual 409.
  if (task.state !== 'ready') return
  const queued = await trx
    .selectFrom('runs')
    .select(['id', 'branch', 'pr_number'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .where('status', '=', 'queued')
    .execute()
  if (queued.some((run) => run.branch !== null && run.pr_number !== null))
    throw new ConflictError('This run continues a pull request; cancel it or send it on', {
      reason: 'continues_pull_request',
    })
  const reason = 'the task was marked done'
  for (const run of queued) {
    await trx
      .updateTable('runs')
      .set({ status: 'cancelled', ended_at: now, queued_at: null, failure_reason: reason })
      .where('id', '=', run.id)
      .execute()
    await endRunWithFailure(trx, run.id, plainFailure('cancelled', reason), null, now)
  }
}

export class TaskService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly tasks: TaskRepository,
    private readonly projects: ProjectRepository,
    private readonly runs: RunRepository,
    private readonly costs: CostService,
    /** The Node platform of the machine the board runs on. */
    private readonly platform: NodeJS.Platform,
    private readonly github: Github,
    /** For why queued work waits for a runner. */
    private readonly clock: () => Date,
    private readonly hosted: boolean,
  ) {}

  /**
   * The owner's mark done. Review is the owner's drag; any other state asks for `mark_done`,
   * which refuses what it must. A Start task in Review has its pull request read first, so no
   * call runs while its rows are held; a card the poller moved during the read is done already.
   */
  private async markDone(task: { id: string; state: TaskState; start: boolean }): Promise<void> {
    const dragged = task.state === 'review'
    const reading =
      dragged && task.start ? await readPullRequest(this.db, this.github, task.id) : undefined
    await this.db.transaction().execute(async (trx) => {
      if (reading !== undefined) {
        const { state } = await trx
          .selectFrom('tasks')
          .select('state')
          .where('id', '=', task.id)
          .forUpdate()
          .executeTakeFirstOrThrow()
        if (state === 'done') return
      }
      if (task.state === 'ready') await cancelQueuedRuns(trx, task.id, this.clock())
      await moveTask(trx, task.id, dragged ? 'drag_done' : 'mark_done')
      if (reading !== undefined) await settleStartResult(trx, task.id, reading)
    })
  }

  private async project(key: string): Promise<ProjectView> {
    const project = await this.projects.byKey(key)
    if (project === undefined) throw new NotFoundError('No such project')
    return project
  }

  /** The task as `viewerId` reads it. */
  async get(
    id: string,
    viewerId: string | null = null,
  ): Promise<TaskView & { host_os: HostOs | null; runner_wait: RunnerWait | null }> {
    const task = await this.tasks.get(id)
    if (task === undefined) throw new NotFoundError('No such task')
    const wait = this.hosted
      ? await runnerWait(this.db, id, viewerId, this.clock())
      : await localRunnerWait(this.db, id, this.clock())
    return { ...task, host_os: hostOs(this.platform), runner_wait: wait }
  }

  async board(key: string): Promise<{ project: ProjectView; tasks: TaskCard[] }> {
    const project = await this.project(key)
    const cards = await this.tasks.board(project.id, project.key)
    const ids = cards.map((card) => card.id)
    const [latest, totals] = await Promise.all([
      this.runs.latestByTask(ids),
      this.costs.totals(ids),
    ])
    return {
      project,
      tasks: cards.map((card) => {
        const run = latest.get(card.id)
        const cost = totals.get(card.id)
        return {
          ...card,
          phase: run?.phase ?? null,
          attempt: run?.attempt ?? null,
          pr_url: run?.pr_url ?? null,
          models: cost?.models ?? [],
          cost_usd: cost?.usd ?? 0,
          cost_complete: cost?.complete ?? true,
        }
      }),
    }
  }

  async create(
    key: string,
    input: { title: string; description_md?: string; budget_usd?: number; platforms?: Platform[] },
    createdBy: string | null = null,
  ): Promise<TaskView> {
    const project = await this.project(key)
    const id = await this.tasks.insert(project.id, { ...input, createdBy })
    await publish(this.db, { topic: 'task.updated', taskId: id })
    return this.get(id, createdBy)
  }

  async patch(
    id: string,
    input: {
      title?: string
      description_md?: string
      budget_usd?: number | null
      position?: number
      test_command_id?: string | null
      platforms?: Platform[]
      state?: 'done'
    },
    viewerId: string | null = null,
  ): Promise<TaskView> {
    const task = await this.get(id)
    const { state, ...fields } = input
    // A draft reads the description it started with; later runs read the approved spec.
    if (fields.description_md !== undefined && !DESCRIBABLE.includes(task.state))
      throw new ConflictError(`The description is fixed in ${task.state}`, { state: task.state })
    if (fields.title !== undefined && !DESCRIBABLE.includes(task.state))
      throw new ConflictError(`The title is fixed in ${task.state}`, { state: task.state })
    if (fields.test_command_id !== undefined) {
      if (task.start)
        throw new ConflictError('A Start task’s test command is the one its spec names', {
          state: task.state,
        })
      if (task.state === 'done')
        throw new ConflictError('The test command of a finished task is fixed', {
          state: task.state,
        })
      if (fields.test_command_id !== null) {
        const project = await this.project(task.project.key)
        if ((await this.projects.testCommand(project.id, fields.test_command_id)) === undefined)
          throw new ValidationError('No such test command in this project', {
            field: 'test_command_id',
          })
      }
    }
    if (state === 'done') await this.markDone(task)
    if (Object.keys(fields).length > 0) {
      await this.tasks.update(id, fields)
      await publish(this.db, { topic: 'task.updated', taskId: id })
    }
    return this.get(id, viewerId)
  }

  /** Renumbers every column to 1, 2, … n in its current order; returns how many tasks changed. */
  async reorder(key: string): Promise<{ reordered: number }> {
    const project = await this.project(key)
    return this.db.transaction().execute(async (trx) => {
      const rows = await this.tasks.lockForReorder(trx, project.id)
      const positions = renumber(rows)
      let reordered = 0
      for (const row of rows) {
        const next = positions.get(row.id)
        if (next === undefined || next === row.position) continue
        await this.tasks.setPosition(trx, row.id, next)
        await publish(trx, { topic: 'task.updated', taskId: row.id })
        reordered += 1
      }
      return { reordered }
    })
  }
}
