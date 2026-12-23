import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import type { DayUsage } from '../costs/cost.service.js'
import type { FigureRequest, FigureTask, PullStanding, Range } from './report.figures.js'

type Stored = Extract<PullStanding, { at: Date }>

/** Every task of the project with its spec and delivery runs, versions and requests. */
export async function reportTasks(db: Kysely<Database>, projectId: string): Promise<FigureTask[]> {
  const tasks = await db
    .selectFrom('tasks')
    .select(['id', 'state'])
    .where('project_id', '=', projectId)
    .execute()
  const byId = new Map<string, FigureTask>(
    tasks.map((task) => [task.id, { ...task, runs: [], specs: [], requests: [] }]),
  )

  const runs = await db
    .selectFrom('runs')
    .innerJoin('tasks', 'tasks.id', 'runs.task_id')
    .select([
      'runs.id',
      'runs.task_id',
      'runs.kind',
      'runs.number',
      'runs.note',
      'runs.pr_number',
      'runs.continues_run',
      'runs.status',
      'runs.failure_reason',
      'runs.created_at',
      'runs.ended_at',
    ])
    .where('tasks.project_id', '=', projectId)
    .where('runs.kind', 'in', ['spec', 'delivery'])
    .execute()
  const failures = await db
    .selectFrom('run_failures')
    .innerJoin('runs', 'runs.id', 'run_failures.run_id')
    .innerJoin('tasks', 'tasks.id', 'runs.task_id')
    .select(['run_failures.run_id', 'run_failures.cause', 'run_failures.created_at'])
    .where('tasks.project_id', '=', projectId)
    .where('run_failures.final', '=', true)
    .orderBy('run_failures.created_at')
    .execute()
  // The latest final row of a run wins.
  const failureOf = new Map(
    failures.map((row) => [row.run_id, { cause: row.cause, createdAt: row.created_at }]),
  )
  for (const run of runs) {
    byId.get(run.task_id ?? '')?.runs.push({
      id: run.id,
      kind: run.kind === 'spec' ? 'spec' : 'delivery',
      number: run.number,
      note: run.note,
      prNumber: run.pr_number,
      continuesRun: run.continues_run,
      status: run.status,
      failureReason: run.failure_reason,
      createdAt: run.created_at,
      endedAt: run.ended_at,
      failure: failureOf.get(run.id) ?? null,
    })
  }

  const specs = await db
    .selectFrom('specs')
    .innerJoin('tasks', 'tasks.id', 'specs.task_id')
    .select([
      'specs.task_id',
      'specs.version',
      'specs.created_at',
      'specs.approved_at',
      'specs.run_id',
    ])
    .where('tasks.project_id', '=', projectId)
    .execute()
  for (const spec of specs) {
    byId.get(spec.task_id)?.specs.push({
      version: spec.version,
      createdAt: spec.created_at,
      approvedAt: spec.approved_at,
      byHand: spec.run_id === null,
    })
  }

  const requests = await db
    .selectFrom('approval_requests')
    .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
    .innerJoin('tasks', 'tasks.id', 'runs.task_id')
    .select([
      'runs.task_id',
      'approval_requests.kind',
      'approval_requests.status',
      sql<string | null>`approval_requests.answer ->> 'option_id'`.as('option_id'),
      sql<number>`coalesce(jsonb_array_length(approval_requests.questions), 0)`.as('questions'),
      'approval_requests.created_at',
      'approval_requests.answered_at',
    ])
    .where('tasks.project_id', '=', projectId)
    .execute()
  for (const request of requests) {
    const entry: FigureRequest = {
      kind: request.kind,
      status: request.status,
      optionId: request.option_id,
      questions: Number(request.questions),
      createdAt: request.created_at,
      answeredAt: request.answered_at,
    }
    byId.get(request.task_id ?? '')?.requests.push(entry)
  }

  return [...byId.values()]
}

/** The project's stored pull request results, by number. */
export async function storedPulls(
  db: Kysely<Database>,
  projectId: string,
): Promise<Map<number, Stored>> {
  const rows = await db
    .selectFrom('pull_results')
    .select(['pr_number', 'result', 'at'])
    .where('project_id', '=', projectId)
    .execute()
  return new Map(rows.map((row) => [row.pr_number, { state: row.result, at: row.at }]))
}

/**
 * The usage in the range of every run of the project, of a task or not, summed per model and day.
 */
export async function spentUsage(
  db: Kysely<Database>,
  projectId: string,
  { from, to }: Range,
): Promise<DayUsage[]> {
  let query = db
    .selectFrom('events')
    .innerJoin('runs', 'runs.id', 'events.run_id')
    .leftJoin('tasks', 'tasks.id', 'runs.task_id')
    .select((eb) => [
      'events.model',
      eb.fn<Date>('date_trunc', [eb.val('day'), eb.ref('events.ts')]).as('day'),
      eb.fn.sum<number>('events.input').as('input'),
      eb.fn.sum<number>('events.output').as('output'),
      eb.fn.sum<number>('events.cache_read').as('cache_read'),
      eb.fn.sum<number>('events.cache_write').as('cache_write'),
      eb.fn.sum<number>('events.cache_write_5m').as('cache_write_5m'),
    ])
    .where((eb) =>
      eb.or([eb('tasks.project_id', '=', projectId), eb('runs.project_id', '=', projectId)]),
    )
    .where('events.model', 'is not', null)
    .where(sql`events.input + events.output + events.cache_read + events.cache_write`, '>', 0)
    .groupBy(['events.model', 'day'])
  if (from !== null) query = query.where('events.ts', '>=', from)
  if (to !== null) query = query.where('events.ts', '<', to)
  return query.execute()
}
