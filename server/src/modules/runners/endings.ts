import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import {
  publish,
  publishIdeasUpdated,
  publishMockupsUpdated,
  publishSlotChange,
} from '../../shared/bus.js'
import type { FailureCause, HelpStatus, RunKind, RunStatus } from '../../shared/vocabulary.js'
import { endHelpRun } from '../approvals/help.service.js'
import { endRunWithFailure, plainFailure } from '../runs/run-failure.repository.js'
import { moveFacts, moveTask } from '../tasks/task.moves.js'
import { nextState } from '../tasks/transitions.js'

/** What is being taken away: a user's runner, or a user's membership of a project. */
export type Removal = { runnerId: string } | { projectId: string; userId: string }

/** The causes of a run a removal ended, which its runner learns of in its next heartbeat. */
export const REMOVAL_CAUSES: readonly FailureCause[] = ['runner_removed', 'member_removed']

const UNFINISHED: readonly RunStatus[] = ['queued', 'running', 'paused', 'blocked']
const ACTIVE_HELPS: readonly HelpStatus[] = ['queued', 'running']

const causeOf = (removal: Removal): FailureCause =>
  'runnerId' in removal ? 'runner_removed' : 'member_removed'

const sentenceOf = (removal: Removal): string =>
  'runnerId' in removal ? 'its runner was removed' : 'its starter was removed from the project'

interface EndingRun {
  id: string
  kind: RunKind
  task_id: string | null
  project_id: string | null
  cancel_requested: boolean
}

interface EndingHelp {
  id: string
  run_id: string
  phase_id: string | null
  task_id: string | null
  project_id: string | null
  decision: string
}

interface Ending {
  runs: EndingRun[]
  helps: EndingHelp[]
}

/** The project of a run joined as `runs`: its task's, or its own. */
const project = sql<string>`coalesce(tasks.project_id, runs.project_id)`

/**
 * Everything a removal ends: the unfinished runs, and the unfinished helps, those that need one
 * of these runs' worktrees among them. The removal and the count shown before it both read this.
 */
async function endingWork(db: Kysely<Database>, removal: Removal): Promise<Ending> {
  const runs = await db
    .selectFrom('runs')
    .leftJoin('tasks', 'tasks.id', 'runs.task_id')
    .select([
      'runs.id',
      'runs.kind',
      'runs.task_id',
      'runs.cancel_requested',
      project.as('project_id'),
    ])
    .where('runs.status', 'in', UNFINISHED)
    // A help's run ends with its help.
    .where('runs.kind', '!=', 'help')
    .$if('runnerId' in removal, (query) =>
      query.where('runs.runner_id', '=', (removal as { runnerId: string }).runnerId),
    )
    .$if('userId' in removal, (query) => {
      const { userId, projectId } = removal as { userId: string; projectId: string }
      return query.where('runs.started_by', '=', userId).where(project, '=', projectId)
    })
    .orderBy('runs.id')
    .execute()
  const ids = runs.map((run) => run.id)
  const needsOne = sql<boolean>`(
    (helps.decision = 'question' and helps.run_id = any(${ids}::uuid[]))
    or (helps.subject->>'task_state' = 'blocked'
      and helps.subject->>'run_id' = any(${ids}::text[])))`
  const helps = await db
    .selectFrom('helps')
    .innerJoin('runs', 'runs.id', 'helps.run_id')
    .leftJoin('tasks', 'tasks.id', 'runs.task_id')
    .select([
      'helps.id',
      'helps.run_id',
      'helps.phase_id',
      'helps.decision',
      'runs.task_id',
      project.as('project_id'),
    ])
    .where('helps.status', 'in', ACTIVE_HELPS)
    .where((eb) => {
      if ('runnerId' in removal)
        return eb.or([
          eb.and([
            eb('helps.status', '=', 'running'),
            eb('helps.runner_id', '=', removal.runnerId),
          ]),
          needsOne,
        ])
      return eb.or([
        eb.and([eb('runs.started_by', '=', removal.userId), eb(project, '=', removal.projectId)]),
        needsOne,
      ])
    })
    .orderBy('helps.id')
    .execute()
  return { runs, helps }
}

const countOf = ({ runs, helps }: Ending): number =>
  new Set([...runs.map((run) => run.id), ...helps.map((help) => help.run_id)]).size

/** How many runs the removal would fail, as it stands now. */
export async function countEnding(db: Kysely<Database>, removal: Removal): Promise<number> {
  return countOf(await endingWork(db, removal))
}

/**
 * Ends what a removal takes away, in the caller's transaction, which has locked the runner or the
 * membership already, and answers how many runs it failed. The helps end first, so that no card's
 * move marks one of them `stopped`.
 */
export async function endWork(
  trx: Transaction<Database>,
  removal: Removal,
  now: Date,
): Promise<number> {
  const ending = await endingWork(trx, removal)
  for (const help of ending.helps) await endHelp(trx, help, sentenceOf(removal), now)
  for (const run of ending.runs) await endRun(trx, run, removal, now)

  const runIds = [...ending.runs.map((run) => run.id), ...ending.helps.map((help) => help.run_id)]
  if (runIds.length > 0)
    await trx
      .updateTable('approval_requests')
      .set({ status: 'withdrawn' })
      .where('run_id', 'in', runIds)
      .where('status', 'in', ['open', 'expired'])
      .execute()
  await dropTokensAndCleanups(
    trx,
    removal,
    ending.helps.map((help) => help.id),
  )

  for (const run of ending.runs) await moveCard(trx, run)
  await announce(trx, ending)
  return countOf(ending)
}

async function endHelp(
  trx: Transaction<Database>,
  help: EndingHelp,
  reason: string,
  now: Date,
): Promise<void> {
  const ended = await trx
    .updateTable('helps')
    .set({ status: 'failed', reason, ended_at: now })
    .where('id', '=', help.id)
    .where('status', 'in', ACTIVE_HELPS)
    .returning('id')
    .executeTakeFirst()
  if (ended === undefined) return
  if (help.phase_id !== null)
    await trx
      .updateTable('phases')
      .set({ status: 'failed', interrupted: true, ended_at: now })
      .where('id', '=', help.phase_id)
      .where('status', 'in', ['running', 'paused'])
      .execute()
  await endHelpRun(trx, help.run_id, 'failed', reason, now)
}

async function endRun(
  trx: Transaction<Database>,
  run: EndingRun,
  removal: Removal,
  now: Date,
): Promise<void> {
  const reason = sentenceOf(removal)
  const ended = await trx
    .updateTable('runs')
    .set({
      status: 'failed',
      failure_reason: reason,
      ended_at: now,
      pending: null,
      queued_at: null,
      resume_message: null,
    })
    .where('id', '=', run.id)
    .where('status', 'in', UNFINISHED)
    .returning('id')
    .executeTakeFirst()
  if (ended === undefined) return
  await trx
    .updateTable('phases')
    .set({ status: 'failed', interrupted: true, ended_at: now })
    .where('run_id', '=', run.id)
    .where('status', 'in', ['running', 'paused'])
    .execute()
  if (run.kind === 'spec' || run.kind === 'delivery')
    await endRunWithFailure(trx, run.id, plainFailure(causeOf(removal), reason), null, now)
}

/**
 * Refuses every run token of what was carried or just ended, and drops the cleanups waiting for
 * it: nothing is left that would claim them.
 */
async function dropTokensAndCleanups(
  trx: Transaction<Database>,
  removal: Removal,
  endedHelps: readonly string[],
): Promise<void> {
  const carried =
    'runnerId' in removal
      ? sql<boolean>`runs.runner_id = ${removal.runnerId}`
      : sql<boolean>`runs.started_by = ${removal.userId}::uuid and coalesce(
          (select tasks.project_id from tasks where tasks.id = runs.task_id),
          runs.project_id) = ${removal.projectId}::uuid`
  const helped =
    'runnerId' in removal
      ? sql<boolean>`helps.runner_id = ${removal.runnerId}`
      : sql<boolean>`helps.run_id in (select runs.id from runs where ${carried})`
  await sql`delete from run_tokens
    where run_id in (select runs.id from runs where ${carried})
      or help_id in (select helps.id from helps where ${helped})
      or help_id = any(${endedHelps}::uuid[])`.execute(trx)
  await sql`update runs set pending = null, queued_at = null
    where runs.pending = 'cleanup' and ${carried}`.execute(trx)
}

/** Where Cancel would put the card. One a Cancel already moved stays where it is. */
async function moveCard(trx: Transaction<Database>, run: EndingRun): Promise<void> {
  if (run.task_id === null || run.cancel_requested) return
  if (run.kind !== 'spec' && run.kind !== 'delivery') return
  const task = await trx
    .selectFrom('tasks')
    .select('state')
    .where('id', '=', run.task_id)
    .forUpdate()
    .executeTakeFirstOrThrow()
  const move = run.kind === 'spec' ? 'drop_draft' : 'cancel'
  const facts = await moveFacts(trx, run.task_id)
  if (nextState(task.state, move, facts) !== undefined)
    await moveTask(trx, run.task_id, move, facts)
}

/** Tells the open cards and pages, and wakes the claims a freed slot lets through. */
async function announce(trx: Transaction<Database>, { runs, helps }: Ending): Promise<void> {
  for (const run of runs) {
    if (run.task_id === null) {
      if (run.project_id === null) continue
      if (run.kind === 'mockup') await publishMockupsUpdated(trx, run.project_id)
      else await publishIdeasUpdated(trx, run.project_id)
      continue
    }
    await publish(trx, { topic: 'task.updated', taskId: run.task_id })
    if (run.kind === 'spec' || run.kind === 'delivery')
      await publishSlotChange(trx, run.task_id, { wake: { runId: run.id } })
  }
  for (const help of helps) {
    if (help.task_id !== null) await publish(trx, { topic: 'help.updated', taskId: help.task_id })
    else if (help.project_id === null) continue
    else if (help.decision === 'mockup') await publishMockupsUpdated(trx, help.project_id)
    else await publishIdeasUpdated(trx, help.project_id)
  }
}
