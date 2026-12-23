import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import type { FailureCause, PhaseName, Stage } from '../../shared/vocabulary.js'

/** What a failure of a run says; the runner's `failure` object after the server has read it. */
export interface FailureRecord {
  cause: FailureCause
  stage: Stage | null
  phase: PhaseName | null
  attempt: number | null
  phaseId: string | null
  reason: string
  detail: unknown
}

export interface RunFailureView {
  id: string
  final: boolean
  stage: string | null
  phase: string | null
  phase_id: string | null
  attempt: number | null
  cause: FailureCause
  reason: string
  detail: unknown
  created_at: Date
}

type Db = Kysely<Database> | Transaction<Database>

/** A cause with no more to say than its reason: a server-side end. */
export const plainFailure = (
  cause: FailureCause,
  reason: string,
  where: Partial<Pick<FailureRecord, 'stage' | 'phase' | 'attempt'>> = {},
): FailureRecord => ({
  cause,
  stage: where.stage ?? null,
  phase: where.phase ?? null,
  attempt: where.attempt ?? null,
  phaseId: null,
  reason,
  detail: null,
})

export async function insertRunFailure(
  db: Db,
  runId: string,
  failure: FailureRecord,
  options: { final: boolean; eventId?: string | null; at?: Date },
): Promise<void> {
  await db
    .insertInto('run_failures')
    .values({
      run_id: runId,
      event_id: options.eventId ?? null,
      ...(options.at === undefined ? {} : { created_at: options.at }),
      final: options.final,
      stage: failure.stage,
      phase: failure.phase,
      attempt: failure.attempt,
      phase_id: failure.phaseId,
      cause: failure.cause,
      reason: failure.reason,
      detail:
        failure.detail === null || failure.detail === undefined
          ? null
          : JSON.stringify(failure.detail),
    })
    .onConflict((oc) => oc.column('event_id').doNothing())
    .execute()
}

/**
 * The run's one final row. A run that already has one keeps it: a Cancel the server carried out
 * is not written again by a late `run_end`. Returns the reason the run's `failure_reason` takes.
 */
export async function endRunWithFailure(
  db: Db,
  runId: string,
  failure: FailureRecord,
  eventId: string | null,
  at?: Date,
): Promise<string> {
  const existing = await db
    .selectFrom('run_failures')
    .select('reason')
    .where('run_id', '=', runId)
    .where('final', '=', true)
    .executeTakeFirst()
  if (existing !== undefined) return existing.reason
  await insertRunFailure(db, runId, failure, { final: true, eventId, ...(at ? { at } : {}) })
  return failure.reason
}

export async function failuresOfRuns(
  db: Db,
  runIds: readonly string[],
): Promise<Map<string, RunFailureView[]>> {
  const byRun = new Map<string, RunFailureView[]>()
  if (runIds.length === 0) return byRun
  const rows = await db
    .selectFrom('run_failures')
    .selectAll()
    .where('run_id', 'in', runIds)
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  for (const row of rows) {
    const list = byRun.get(row.run_id) ?? []
    list.push({
      id: row.id,
      final: row.final,
      stage: row.stage,
      phase: row.phase,
      phase_id: row.phase_id,
      attempt: row.attempt,
      cause: row.cause,
      reason: row.reason,
      detail: row.detail ?? null,
      created_at: row.created_at,
    })
    byRun.set(row.run_id, list)
  }
  return byRun
}

export interface CardFailure {
  cause: FailureCause
  reason: string
  stage: string | null
  phase: string | null
  attempt: number | null
}

/**
 * Why each of these tasks' latest spec or delivery run failed: its final row, else the run's own
 * `failure_reason` as cause `other` (a run that ended before the table). A task whose latest run
 * has neither is left out.
 */
export async function latestFailures(
  db: Db,
  taskIds: readonly string[],
): Promise<Map<string, CardFailure>> {
  const result = new Map<string, CardFailure>()
  if (taskIds.length === 0) return result
  const runs = await db
    .selectFrom('runs')
    .select(['id', 'task_id', 'failure_reason'])
    .where('task_id', 'in', taskIds)
    .where('kind', 'in', ['spec', 'delivery'])
    .distinctOn('task_id')
    .orderBy('task_id')
    .orderBy('created_at', 'desc')
    .execute()
  if (runs.length === 0) return result
  const finals = await db
    .selectFrom('run_failures')
    .select(['run_id', 'cause', 'reason', 'stage', 'phase', 'attempt'])
    .where(
      'run_id',
      'in',
      runs.map((run) => run.id),
    )
    .where('final', '=', true)
    .execute()
  for (const run of runs) {
    if (run.task_id === null) continue
    const row = finals.find((final) => final.run_id === run.id)
    if (row !== undefined) {
      const { run_id: _run, ...failure } = row
      result.set(run.task_id, failure)
    } else if (run.failure_reason !== null && run.failure_reason !== '')
      result.set(run.task_id, {
        cause: 'other',
        reason: run.failure_reason,
        stage: null,
        phase: null,
        attempt: null,
      })
  }
  return result
}
