import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import { NotFoundError } from '../../shared/errors.js'

/** What a registered runner may be handed, as it stood when the claim locked it. */
export interface Claimant {
  runnerId: string
  ownerId: string
  /** The projects its owner is a member of: held work of any other is not handed over. */
  member: string[]
  /** Those whose unheld work it takes: none for the built-in user, who never signs in. */
  serves: string[]
}

/**
 * The claimant for one claim, inside its transaction; null once the runner is removed. The runner's
 * row and its owner's memberships are locked for share, so a removal waits for the claim and then
 * ends what it took, or the claim waits for the removal and takes nothing. Every claim locks these
 * before any run or help, the order a removal takes them in.
 */
export async function lockClaimant(
  trx: Transaction<Database>,
  runnerId: string,
): Promise<Claimant | null> {
  const runner = await trx
    .selectFrom('runners')
    .select(['owner_id', 'all_projects'])
    .where('id', '=', runnerId)
    .where('removed_at', 'is', null)
    .forShare()
    .executeTakeFirst()
  if (runner === undefined) return null
  const member = (
    await trx
      .selectFrom('project_members')
      .select('project_id')
      .where('user_id', '=', runner.owner_id)
      .forShare()
      .execute()
  ).map((row) => row.project_id)
  const owner = await trx
    .selectFrom('users')
    .select('is_builtin')
    .where('id', '=', runner.owner_id)
    .executeTakeFirstOrThrow()
  const listed = runner.all_projects
    ? null
    : (
        await trx
          .selectFrom('runner_projects')
          .select('project_id')
          .where('runner_id', '=', runnerId)
          .execute()
      ).map((row) => row.project_id)
  const serves = owner.is_builtin
    ? []
    : member.filter((id) => listed === null || listed.includes(id))
  return { runnerId, ownerId: runner.owner_id, member, serves }
}

const oneOf = (column: RawBuilder<unknown>, ids: string[]) =>
  sql<boolean>`${column} = any(${ids}::uuid[])`

/** A run's project: its task's, or its own when it has none. */
const projectOfRun = (run: string) =>
  sql`coalesce((select of_task.project_id from tasks as of_task
    where of_task.id = ${sql.ref(`${run}.task_id`)}), ${sql.ref(`${run}.project_id`)})`

/** The run aliased `run` is one the claimant holds, of a project its owner is still in. */
const heldBy = (claimant: Claimant, run: string) =>
  sql<boolean>`(${sql.ref(`${run}.runner_id`)} = ${claimant.runnerId}
    and ${oneOf(projectOfRun(run), claimant.member)})`

/** The run aliased `run` was started by the claimant's owner, in a project the runner serves. */
const startedFor = (claimant: Claimant, run: string) =>
  sql<boolean>`(${sql.ref(`${run}.started_by`)} = ${claimant.ownerId}::uuid
    and ${oneOf(projectOfRun(run), claimant.serves)})`

/** Held work goes to its holder alone; work no runner holds, to a runner of the run's starter. */
export function claimableRun(claimant: Claimant): RawBuilder<boolean> {
  return sql<boolean>`case when runs.runner_id is null
    then ${startedFor(claimant, 'runs')} else ${heldBy(claimant, 'runs')} end`
}

/** A help about a blocked run, which reads that run's worktree. */
const ofBlockedRun = sql<boolean>`(helps.subject->>'run_id' is not null
  and helps.subject->>'task_state' = 'blocked')`

/** The run a help is about. */
export const askedRun = sql`case when ${ofBlockedRun}
  then (helps.subject->>'run_id')::uuid else helps.run_id end`

/** A help that reads the worktree of the run it is about, so only its holder can give it. */
export const readsWorktree = sql<boolean>`(helps.decision = 'question' or ${ofBlockedRun})`

/**
 * A question's help, and a decision help that reads a paused run's worktree, go to the holder of
 * that run; any other help makes a checkout of its own and goes to a runner of its starter.
 */
export function claimableHelp(claimant: Claimant): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from runs as asked
    where asked.id = ${askedRun}
      and case when ${readsWorktree}
        then ${heldBy(claimant, 'asked')} else ${startedFor(claimant, 'asked')} end
  )`
}

/**
 * A local board has no registrations: held work is left for the runner that holds it, by the name
 * it sends, and work no runner holds is any runner's.
 */
export function localRun(runnerId: string): RawBuilder<boolean> {
  return sql<boolean>`(runs.runner_id is null or runs.runner_id = ${runnerId})`
}

/** The same for a help: only one that reads another runner's worktree is left. */
export function localHelp(runnerId: string): RawBuilder<boolean> {
  return sql<boolean>`not exists (
    select 1 from runs as asked
    where asked.id = ${askedRun} and ${readsWorktree} and asked.runner_id <> ${runnerId}
  )`
}

/** Refuses a run that is not the runner's, as one that does not exist. */
export async function requireHeldRun(
  db: Kysely<Database>,
  runId: string,
  runnerId: string,
): Promise<void> {
  const row = await db
    .selectFrom('runs')
    .select('id')
    .where('id', '=', runId)
    .where('runner_id', '=', runnerId)
    .executeTakeFirst()
  if (row === undefined) throw new NotFoundError('No such run')
}

/** Refuses a help that is not the runner's, as one that does not exist. */
export async function requireHeldHelp(
  db: Kysely<Database>,
  helpId: string,
  runnerId: string,
): Promise<void> {
  const row = await db
    .selectFrom('helps')
    .select('id')
    .where('id', '=', helpId)
    .where('runner_id', '=', runnerId)
    .executeTakeFirst()
  if (row === undefined) throw new NotFoundError('No such help')
}

/**
 * Refuses a run the runner may not read, as one that does not exist. It reads the runs it holds,
 * and the earlier runs of a send-back chain of one it holds, in projects its owner is still in.
 */
export async function requireReadableRun(
  db: Kysely<Database>,
  runId: string,
  runner: { id: string; ownerId: string },
): Promise<void> {
  const { rows } = await sql`
    with recursive chain as (
      select held.id, held.task_id, held.continues_run from runs as held
      join tasks on tasks.id = held.task_id
      join project_members as member
        on member.project_id = tasks.project_id and member.user_id = ${runner.ownerId}
      where held.runner_id = ${runner.id}
      union
      select earlier.id, earlier.task_id, earlier.continues_run from runs as earlier
      join chain on earlier.task_id = chain.task_id and earlier.number = chain.continues_run
      where earlier.kind = 'delivery'
    )
    select 1 from chain where id = ${runId} limit 1`.execute(db)
  if (rows.length === 0) throw new NotFoundError('No such run')
}
