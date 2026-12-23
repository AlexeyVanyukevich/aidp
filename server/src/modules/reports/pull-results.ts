import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { GhFailedError, type Github } from '../github/resolver.js'

/**
 * Reads GitHub in the background for every delivery run's pull request with no stored result, and
 * stores the final ones. It remembers in memory which ones its latest read found open. Apart from
 * the PR poller, so a long first pass delays no card.
 */
export class PullResults {
  private readonly open = new Set<string>()
  private running: Promise<void> | undefined
  private timer: NodeJS.Timeout | undefined
  private stopped = false

  constructor(
    private readonly db: Kysely<Database>,
    private readonly github: Github,
    private readonly log: { warn(obj: object, msg: string): void },
  ) {}

  /** Whether the latest read of this pull request answered open. */
  isOpen(projectId: string, number: number): boolean {
    return this.open.has(`${projectId}:${number}`)
  }

  /** One pass over the unsettled pull requests; a call during a pass joins it. */
  pass(): Promise<void> {
    this.running ??= this.readAll().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async readAll(): Promise<void> {
    const pulls = await this.db
      .selectFrom('runs')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .select(['tasks.project_id', 'runs.pr_number'])
      .distinct()
      .where('runs.kind', '=', 'delivery')
      .where('runs.pr_number', 'is not', null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('pull_results')
              .select('pull_results.pr_number')
              .whereRef('pull_results.project_id', '=', 'tasks.project_id')
              .whereRef('pull_results.pr_number', '=', 'runs.pr_number'),
          ),
        ),
      )
      .orderBy('tasks.project_id')
      .orderBy('runs.pr_number')
      .execute()
    for (const pull of pulls) {
      if (this.stopped) return
      if (pull.pr_number !== null) await this.read(pull.project_id, pull.pr_number)
    }
  }

  private async read(projectId: string, number: number): Promise<void> {
    const key = `${projectId}:${number}`
    try {
      const pulls = await this.github.forProject(projectId)
      const answer = await pulls.result(number)
      if (answer.state === 'OPEN') {
        this.open.add(key)
        return
      }
      await this.db
        .insertInto('pull_results')
        .values({
          project_id: projectId,
          pr_number: number,
          result: answer.state === 'MERGED' ? 'merged' : 'closed',
          at: answer.at,
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute()
      this.open.delete(key)
    } catch (error) {
      // Every error: one pull request must not end the pass.
      this.open.delete(key)
      this.log.warn(
        error instanceof GhFailedError
          ? { projectId, number, stderr: error.details?.stderr }
          : { projectId, number, err: error },
        'could not read a pull request for the report',
      )
    }
  }

  /** A pass at once, then one every `intervalMs`. */
  start(intervalMs: number): void {
    const run = () => {
      this.pass().catch((error: unknown) =>
        this.log.warn({ err: error }, 'the pull result reading failed'),
      )
    }
    this.stopped = false
    run()
    this.timer = setInterval(run, intervalMs)
  }

  /** Ends the pass in flight before its next read. */
  stop(): void {
    this.stopped = true
    clearInterval(this.timer)
  }
}
