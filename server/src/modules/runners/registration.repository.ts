import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'

/** The constraint that keeps the names of a user's current runners unique ignoring case. */
const NAME_INDEX = 'runners_owner_name'

/** Whether the database refused a name because another current runner of the user has it. */
export function isTakenRunnerName(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505' &&
    (error as { constraint?: string }).constraint === NAME_INDEX
  )
}

export interface RunnerRow {
  id: string
  name: string
  all_projects: boolean
  allow_untested: boolean
  last_seen_at: Date | null
}

/** A user's runners that are not removed, oldest first; one of them when `id` is given. */
export async function runnerRows(
  db: Kysely<Database>,
  ownerId: string,
  id?: string,
): Promise<RunnerRow[]> {
  return db
    .selectFrom('runners')
    .select(['id', 'name', 'all_projects', 'allow_untested', 'last_seen_at'])
    .where('owner_id', '=', ownerId)
    .where('removed_at', 'is', null)
    .$if(id !== undefined, (query) => query.where('id', '=', id!))
    .orderBy('created_at')
    .orderBy('id')
    .execute()
}

/** The keys of the projects each runner lists, those its owner still belongs to. */
export async function listedProjects(
  db: Kysely<Database>,
  ownerId: string,
  runnerIds: string[],
): Promise<{ runner_id: string; key: string }[]> {
  if (runnerIds.length === 0) return []
  return db
    .selectFrom('runner_projects')
    .innerJoin('projects', 'projects.id', 'runner_projects.project_id')
    .innerJoin('project_members', 'project_members.project_id', 'projects.id')
    .select(['runner_projects.runner_id', 'projects.key'])
    .where('project_members.user_id', '=', ownerId)
    .where('runner_projects.runner_id', 'in', runnerIds)
    .orderBy('projects.key')
    .execute()
}

export async function replaceProjects(
  trx: Transaction<Database>,
  runnerId: string,
  projectIds: string[],
): Promise<void> {
  await trx.deleteFrom('runner_projects').where('runner_id', '=', runnerId).execute()
  if (projectIds.length === 0) return
  await trx
    .insertInto('runner_projects')
    .values(projectIds.map((projectId) => ({ runner_id: runnerId, project_id: projectId })))
    .execute()
}
