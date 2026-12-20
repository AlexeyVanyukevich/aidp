import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database, MemberRole } from '../../db/schema.js'
import { NotFoundError } from '../../shared/errors.js'

/** Whether a request is scoped to the projects its user belongs to. */
export function isHosted(app: FastifyInstance): boolean {
  return app.config.authMode === 'hosted'
}

export async function memberRole(
  db: Kysely<Database>,
  projectId: string,
  userId: string,
): Promise<MemberRole | undefined> {
  const row = await db
    .selectFrom('project_members')
    .select('role')
    .where('project_id', '=', projectId)
    .where('user_id', '=', userId)
    .executeTakeFirst()
  return row?.role
}

export async function memberProjectIds(db: Kysely<Database>, userId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('project_members')
    .select('project_id')
    .where('user_id', '=', userId)
    .execute()
  return rows.map((row) => row.project_id)
}

/** The keys of the projects a user belongs to. */
export async function memberProjectKeys(db: Kysely<Database>, userId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('projects')
    .innerJoin('project_members', 'project_members.project_id', 'projects.id')
    .select('projects.key')
    .where('project_members.user_id', '=', userId)
    .execute()
  return rows.map((row) => row.key)
}

type Entity = 'project' | 'task' | 'run' | 'spec' | 'approval'

/** The project a record belongs to, or undefined when there is no such record. */
export async function projectOf(
  db: Kysely<Database>,
  entity: Entity,
  value: string,
): Promise<string | undefined> {
  switch (entity) {
    case 'project':
      return (
        await db.selectFrom('projects').select('id').where('key', '=', value).executeTakeFirst()
      )?.id
    case 'task':
      return (
        await db.selectFrom('tasks').select('project_id').where('id', '=', value).executeTakeFirst()
      )?.project_id
    case 'run':
      return (
        (
          await db
            .selectFrom('runs')
            .leftJoin('tasks', 'tasks.id', 'runs.task_id')
            // A run with no task (an ideas run) belongs to its own project.
            .select(sql<string>`coalesce(tasks.project_id, runs.project_id)`.as('project_id'))
            .where('runs.id', '=', value)
            .executeTakeFirst()
        )?.project_id
      )
    case 'spec':
      return (
        await db
          .selectFrom('specs')
          .innerJoin('tasks', 'tasks.id', 'specs.task_id')
          .select('tasks.project_id')
          .where('specs.id', '=', value)
          .executeTakeFirst()
      )?.project_id
    case 'approval':
      return (
        await db
          .selectFrom('approval_requests')
          .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
          .innerJoin('tasks', 'tasks.id', 'runs.task_id')
          .select('tasks.project_id')
          .where('approval_requests.id', '=', value)
          .executeTakeFirst()
      )?.project_id
  }
}

interface Target {
  entity: Entity
  param: string
  /** What the route's own missing-record refusal says, so a hidden record reads the same. */
  message: (value: string) => string
}

/** Which parameter of a route names the record that decides its project. */
function targetOf(url: string): Target | undefined {
  if (url.startsWith('/api/projects/:key/tasks')) {
    return { entity: 'project', param: 'key', message: () => 'No such project' }
  }
  if (url.startsWith('/api/projects/:key')) {
    return { entity: 'project', param: 'key', message: (key) => `No project ${key}` }
  }
  if (url.startsWith('/api/tasks/:id')) {
    return { entity: 'task', param: 'id', message: () => 'No such task' }
  }
  if (url.startsWith('/api/runs/:id')) {
    return { entity: 'run', param: 'id', message: () => 'No such run' }
  }
  if (url.startsWith('/api/specs/:id')) {
    return { entity: 'spec', param: 'id', message: () => 'No such spec' }
  }
  if (url.startsWith('/api/approvals/:id')) {
    return { entity: 'approval', param: 'id', message: () => 'No such approval request' }
  }
  return undefined
}

/**
 * In `hosted` mode, a route that names a record is for its project's members: anyone else, and a
 * record that does not exist, get the route's own "no such record" answer.
 */
export function registerMembershipHook(app: FastifyInstance): void {
  if (!isHosted(app)) return
  app.addHook('preHandler', async (request: FastifyRequest) => {
    const target = targetOf(request.routeOptions.url ?? '')
    if (target === undefined || request.actor === null) return
    const params = request.params as Record<string, string | undefined>
    const value = params[target.param]
    if (value === undefined) return
    const projectId = await projectOf(app.db, target.entity, value)
    const role =
      projectId === undefined ? undefined : await memberRole(app.db, projectId, request.actor.id)
    if (role === undefined) throw new NotFoundError(target.message(value))
  })
}
