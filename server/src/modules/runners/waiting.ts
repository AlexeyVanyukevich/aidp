import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { publish } from '../../shared/bus.js'
import { askedRun, readsWorktree } from './eligibility.js'

/** A runner is connected while its last accepted request is at most this old. */
export const CONNECTED_MS = 90_000

/** Why a card's queued work waits for a runner. `email` is null when it is the viewer's own. */
export type RunnerWait =
  | { reason: 'none_connected'; email: string | null }
  | { reason: 'holder_offline'; email: string | null; name: string }
  | { reason: 'no_starter' }

/** One piece of a task's queued work, and whether a connected runner may take it. */
interface QueuedWork {
  task_id: string
  connected: boolean
  /** The runner that holds it; null for work no runner holds. */
  holder_name: string | null
  holder_owner: string | null
  holder_email: string | null
  starter: string | null
  starter_email: string | null
  starter_builtin: boolean | null
  /** Its starter or holder has a runner that is not removed. */
  registered: boolean
}

interface Filter {
  taskId?: string
  /** Work this user started, or a runner of theirs holds. */
  ownerId?: string
}

/**
 * The queued work of every card, the one that decides a card's line first: its spec or delivery
 * run, then a title or rephrase run, then a help. Who may take each is the claim's rule.
 */
async function queuedWork(db: Kysely<Database>, now: Date, filter: Filter): Promise<QueuedWork[]> {
  const since = new Date(now.getTime() - CONNECTED_MS)
  const ofTask = (column: string) =>
    filter.taskId === undefined ? sql`true` : sql`${sql.ref(column)} = ${filter.taskId}::uuid`
  const ofOwner =
    filter.ownerId === undefined
      ? sql`true`
      : sql`(queued.started_by = ${filter.ownerId}::uuid or holder.owner_id = ${filter.ownerId}::uuid)`
  const { rows } = await sql<QueuedWork>`
    with queued as (
      select runs.task_id, case when runs.kind in ('spec', 'delivery') then 0 else 1 end as rank,
        runs.runner_id, runs.started_by, runs.created_at
      from runs
      where runs.status = 'queued' and runs.kind in ('spec', 'delivery', 'title', 'rephrase')
        and ${ofTask('runs.task_id')}
      union all
      select asked.task_id, 2 as rank,
        case when helps.decision = 'question'
            or (helps.subject->>'run_id' is not null and helps.subject->>'task_state' = 'blocked')
          then asked.runner_id end,
        asked.started_by, helps.created_at
      from helps
      join runs as asked on asked.id = case
        when helps.subject->>'run_id' is not null and helps.subject->>'task_state' = 'blocked'
        then (helps.subject->>'run_id')::uuid else helps.run_id end
      where helps.status = 'queued' and ${ofTask('asked.task_id')}
    )
    select queued.task_id,
      holder.name as holder_name,
      holder.owner_id as holder_owner,
      held_by.email as holder_email,
      queued.started_by as starter,
      starter.email as starter_email,
      starter.is_builtin as starter_builtin,
      exists (
        select 1 from runners as own
        where own.removed_at is null
          and own.owner_id = coalesce(holder.owner_id, queued.started_by)
      ) as registered,
      exists (
        select 1 from runners as able
        where able.removed_at is null and able.last_seen_at >= ${since}
          and case when queued.runner_id is not null then able.id::text = queued.runner_id
            else able.owner_id = queued.started_by
              and exists (
                select 1 from project_members as member
                where member.project_id = tasks.project_id and member.user_id = able.owner_id)
              and (able.all_projects or exists (
                select 1 from runner_projects as listed
                where listed.runner_id = able.id and listed.project_id = tasks.project_id))
          end
      ) as connected
    from queued
    join tasks on tasks.id = queued.task_id
    left join runners as holder on holder.id::text = queued.runner_id
    left join users as held_by on held_by.id = holder.owner_id
    left join users as starter on starter.id = queued.started_by
    where ${ofOwner}
    order by queued.task_id, queued.rank, queued.created_at`.execute(db)
  return rows
}

/** The line a card shows the viewer; null when its queued work, if any, can be taken now. */
export async function runnerWait(
  db: Kysely<Database>,
  taskId: string,
  viewerId: string | null,
  now: Date,
): Promise<RunnerWait | null> {
  const [first] = await queuedWork(db, now, { taskId })
  if (first === undefined || first.connected) return null
  const other = (userId: string | null, email: string | null) =>
    userId === viewerId ? null : email
  if (first.holder_name !== null)
    return {
      reason: 'holder_offline',
      email: other(first.holder_owner, first.holder_email),
      name: first.holder_name,
    }
  if (first.starter === null || first.starter_builtin === true) return { reason: 'no_starter' }
  return { reason: 'none_connected', email: other(first.starter, first.starter_email) }
}

async function publishTasks(db: Kysely<Database>, work: { task_id: string }[]): Promise<void> {
  for (const taskId of new Set(work.map((item) => item.task_id)))
    await publish(db, { topic: 'task.updated', taskId })
}

/** Tells the cards whose queued work a user's runners bear on that one of them changed. */
export async function publishRunnerChange(
  db: Kysely<Database>,
  ownerId: string,
  now: Date,
): Promise<void> {
  await publishTasks(db, await queuedWork(db, now, { ownerId }))
}

/**
 * Tells the cards whose queued work no connected runner may take, which is how one that went
 * offline reaches them. A board with no registered runner publishes nothing.
 */
export async function publishOfflineWaits(db: Kysely<Database>, now: Date): Promise<void> {
  const work = await queuedWork(db, now, {})
  await publishTasks(
    db,
    work.filter((item) => item.registered && !item.connected),
  )
}

/** One piece of a task's queued work that a runner of a local board holds. */
interface HeldWork {
  task_id: string
  runner_id: string
  /** Its holder was sighted within `CONNECTED_MS`. */
  connected: boolean
}

/**
 * A local board's queued held work, in the order that decides a card's line: its spec or delivery
 * run, then a title or rephrase run, then a help only its holder can give. A cleanup is no queued
 * work: its run is not queued.
 */
async function heldWork(
  db: Kysely<Database>,
  now: Date,
  filter: { taskId?: string; runnerId?: string } = {},
): Promise<HeldWork[]> {
  const since = new Date(now.getTime() - CONNECTED_MS)
  const ofTask =
    filter.taskId === undefined ? sql`true` : sql`held.task_id = ${filter.taskId}::uuid`
  const ofRunner =
    filter.runnerId === undefined ? sql`true` : sql`held.runner_id = ${filter.runnerId}`
  const { rows } = await sql<HeldWork>`
    with held as (
      select runs.task_id, case when runs.kind in ('spec', 'delivery') then 0 else 1 end as rank,
        runs.runner_id, runs.created_at
      from runs
      where runs.status = 'queued' and runs.kind in ('spec', 'delivery', 'title', 'rephrase')
      union all
      select asked.task_id, 2 as rank, asked.runner_id, helps.created_at
      from helps
      join runs as asked on asked.id = ${askedRun}
      where helps.status = 'queued' and ${readsWorktree}
    )
    select held.task_id, held.runner_id,
      exists (
        select 1 from runner_sightings as sighting
        where sighting.runner_id = held.runner_id and sighting.last_seen_at >= ${since}
      ) as connected
    from held
    where held.task_id is not null and held.runner_id is not null and ${ofTask} and ${ofRunner}
    order by held.task_id, held.rank, held.created_at`.execute(db)
  return rows
}

/** The line a local board's card shows: its queued held work waits for a runner that is away. */
export async function localRunnerWait(
  db: Kysely<Database>,
  taskId: string,
  now: Date,
): Promise<RunnerWait | null> {
  const [first] = await heldWork(db, now, { taskId })
  if (first === undefined || first.connected) return null
  // There is one owner and no registration: the runner is named by the id it sends.
  return { reason: 'holder_offline', email: null, name: first.runner_id }
}

/** Tells the cards whose queued work a runner holds that it was heard from again. */
export async function publishHolderSighted(
  db: Kysely<Database>,
  runnerId: string,
  now: Date,
): Promise<void> {
  await publishTasks(db, await heldWork(db, now, { runnerId }))
}

/** Tells the cards whose queued work waits for a holder that is away, on a local board. */
export async function publishUnseenHolders(db: Kysely<Database>, now: Date): Promise<void> {
  const work = await heldWork(db, now)
  await publishTasks(
    db,
    work.filter((item) => !item.connected),
  )
}
