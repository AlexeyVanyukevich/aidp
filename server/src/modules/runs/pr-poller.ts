import { endRunWithFailure, plainFailure } from './run-failure.repository.js'
import { execFile } from 'node:child_process'
import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { ConflictError } from '../../shared/errors.js'
import { GhFailedError, type Github } from '../github/resolver.js'
import { settleStartResult } from '../projects/start-result.js'
import { moveTask } from '../tasks/task.moves.js'

export type Gh = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

/**
 * The only `gh` commands the board runs. It reads pull requests, opens them, and on the owner's
 * press merges one (`pr merge`) or closes one (`pr close`). It posts nowhere else.
 */
const GH_COMMANDS: readonly string[] = ['pr view', 'pr list', 'pr create', 'pr merge', 'pr close']

/**
 * The board's `gh`: the program `bin` names (the path `GH_BIN` resolved to, see `resolveGhBin`),
 * started with no shell and no window of its own, and only for the commands above.
 */
export const makeGh =
  (bin: string): Gh =>
  (args) => {
    const command = `${args[0] ?? ''} ${args[1] ?? ''}`
    if (!GH_COMMANDS.includes(command))
      return Promise.reject(new Error(`the board does not run gh ${command}`))
    return new Promise((resolve) => {
      execFile(bin, args, { timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
        resolve({
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
          stdout,
          stderr,
        })
      })
    })
  }

/** Moves cards in Review once their pull request is merged or closed on GitHub. */
export class PrPoller {
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly db: Kysely<Database>,
    private readonly github: Github,
    private readonly log: { warn(obj: object, msg: string): void },
  ) {}

  async tick(): Promise<void> {
    const rows = await this.db
      .selectFrom('tasks')
      .innerJoin('projects', 'projects.id', 'tasks.project_id')
      .innerJoin('runs', 'runs.task_id', 'tasks.id')
      .select([
        'tasks.id as taskId',
        'tasks.number',
        'projects.key as projectKey',
        'runs.id as runId',
        'runs.pr_number',
        'projects.id as projectId',
      ])
      .where('tasks.state', '=', 'review')
      // Each card's latest delivery run, whether or not it opened a pull request: an older run's
      // pull request is not this card's any more (AIDP-298).
      .where('runs.kind', '=', 'delivery')
      .distinctOn('tasks.id')
      .orderBy('tasks.id')
      .orderBy('runs.created_at', 'desc')
      .execute()
    for (const row of rows) {
      if (row.pr_number === null) continue
      let state
      try {
        const pulls = await this.github.forProject(row.projectId)
        state = await pulls.state(row.pr_number)
      } catch (error) {
        if (!(error instanceof GhFailedError)) throw error
        this.log.warn(
          { taskId: row.taskId, stderr: error.details?.stderr },
          'could not read a pull request',
        )
        continue
      }
      const move = state === 'MERGED' ? 'merge' : state === 'CLOSED' ? 'close_pr' : undefined
      if (move === undefined) continue
      try {
        await this.db.transaction().execute(async (trx) => {
          await moveTask(trx, row.taskId, move)
          if (move === 'merge') await settleStartResult(trx, row.taskId, 'merged')
          if (move === 'close_pr') {
            const reason = await endRunWithFailure(
              trx,
              row.runId,
              plainFailure('pr_closed', 'pull request closed without merging', { stage: 'pr' }),
              null,
            )
            await trx
              .updateTable('runs')
              .set({ failure_reason: reason })
              .where('id', '=', row.runId)
              .execute()
          }
        })
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error
        this.log.warn(
          { taskId: row.taskId, key: `${row.projectKey}-${row.number}`, move },
          'the PR poller could not move a card',
        )
      }
    }
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      this.tick().catch((error: unknown) => this.log.warn({ err: error }, 'the PR poller failed'))
    }, intervalMs)
  }

  stop(): void {
    clearInterval(this.timer)
  }
}
