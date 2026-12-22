import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import { publish } from '../../shared/bus.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { GhFailedError, type Github, type PullRequests } from '../github/resolver.js'

export interface Attached {
  number: number
  url: string
}

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*)\/?$/i

/** The number of a pull request of `repo`, given as a number or as its URL. */
function numberOf(given: number | string, repo: string): number {
  if (typeof given === 'number') return given
  const [, named, number] = PULL_URL.exec(given.trim()) ?? []
  if (named?.toLowerCase() !== repo.toLowerCase()) {
    throw new ValidationError(`Give a number or a pull request URL of ${repo}`, {
      field: 'pull_request',
    })
  }
  return Number(number)
}

/** The pull request to attach: the one given, or the open one of the run's branch. */
async function found(
  pulls: PullRequests,
  repo: string,
  branch: string,
  given: number | string | undefined,
): Promise<Attached> {
  if (given === undefined) {
    const open = await pulls.findOpen(branch)
    if (open === undefined) throw new NotFoundError(`No open pull request from ${branch}`)
    return open
  }
  const pull = await pulls.read(numberOf(given, repo))
  if (pull === undefined) throw new NotFoundError('No such pull request')
  if (pull.state !== 'OPEN') {
    throw new ConflictError('The pull request is not open', { reason: 'not_open' })
  }
  if (!pull.sameRepository || pull.branch !== branch) {
    throw new ConflictError(`The pull request is not from ${branch}`, { reason: 'other_branch' })
  }
  return { number: pull.number, url: pull.url }
}

/** A card in Review whose latest delivery run has a branch and no pull request, or `not_offered`. */
async function offered(
  db: Kysely<Database> | Transaction<Database>,
  taskId: string,
  lock: boolean,
): Promise<{ runId: string; branch: string }> {
  let tasks = db.selectFrom('tasks').select('state').where('id', '=', taskId)
  if (lock) tasks = tasks.forUpdate()
  const task = await tasks.executeTakeFirst()
  if (task === undefined) throw new NotFoundError('No such task')
  let runs = db
    .selectFrom('runs')
    .select(['id', 'branch', 'pr_number'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .orderBy('created_at', 'desc')
    .limit(1)
  if (lock) runs = runs.forUpdate()
  const run = await runs.executeTakeFirst()
  if (task.state !== 'review' || !run || run.branch === null || run.pr_number !== null) {
    throw new ConflictError('No pull request can be attached to this card', {
      reason: 'not_offered',
      state: task.state,
    })
  }
  return { runId: run.id, branch: run.branch }
}

/** Gives a run that ended without a pull request the one opened for its branch outside it. */
export async function attachPullRequest(
  db: Kysely<Database>,
  github: Github,
  log: { warn(obj: object, msg: string): void },
  taskId: string,
  given: number | string | undefined,
): Promise<Attached> {
  const { branch } = await offered(db, taskId, false)
  const project = await db
    .selectFrom('tasks')
    .innerJoin('projects', 'projects.id', 'tasks.project_id')
    .select(['projects.github_repo', 'projects.github_token_enc'])
    .where('tasks.id', '=', taskId)
    .executeTakeFirstOrThrow()
  // GitHub is asked before the rows are locked: it can take seconds.
  const pull = await found(github.forRepository(project), project.github_repo, branch, given).catch(
    (error: unknown) => {
      if (error instanceof GhFailedError)
        log.warn({ taskId, ...error.details }, 'could not read a pull request to attach')
      throw error
    },
  )

  await db.transaction().execute(async (trx) => {
    const run = await offered(trx, taskId, true)
    if (run.branch !== branch) {
      throw new ConflictError('The card has a newer run', { reason: 'not_offered' })
    }
    await trx
      .updateTable('runs')
      .set({ pr_number: pull.number, pr_url: pull.url })
      .where('id', '=', run.runId)
      .execute()
    await trx
      .insertInto('artifacts')
      .values({
        run_id: run.runId,
        phase_id: null,
        kind: 'pr',
        body_md: `[#${pull.number}](${pull.url})`,
        uri: pull.url,
        data: null,
      })
      .execute()
    await publish(trx, { topic: 'task.updated', taskId })
  })
  return pull
}
