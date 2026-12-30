import { chosenCommand } from '../runner/chosen-command.js'
import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import { publish } from '../../shared/bus.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { allowPathReason } from '../approvals/allow-path-rules.js'
import { stopHelps } from '../approvals/help.service.js'
import { directoriesAmong } from '../mcp/worktree-paths.js'
import { lockProjectOfTask } from '../projects/project.repository.js'
import { endRunWithFailure, plainFailure } from '../runs/run-failure.repository.js'
import { queueDeliveryRun, queueSpecRun } from '../specs/spec.service.js'
import { planToKeepFor } from './plan-history.queries.js'
import { moveFacts, moveTask } from './task.moves.js'
import { nextState } from './transitions.js'
import { latestTitleRun } from './task.repository.js'
import { DESCRIBABLE } from './task.service.js'

export const ACTIONS = ['cancel', 'rerun', 'resume', 'draft-spec', 'start-run'] as const
export type Action = (typeof ACTIONS)[number]

/** What a resumed agent reads after a block (spec §6). */
export const INTERRUPTED = 'You were interrupted. Continue from where you stopped.'

const blank = (text: string) => text.trim() === ''

/**
 * Cancel: the card leaves its run. A delivery run's card goes to Failed; a draft's goes back
 * where it came from (slice 3 spec, §2).
 */
async function cancel(trx: Transaction<Database>, taskId: string, now: Date): Promise<void> {
  const run = await trx
    .selectFrom('runs')
    .select(['id', 'kind', 'status', 'pending'])
    .where('task_id', '=', taskId)
    .where('kind', 'in', ['spec', 'delivery'])
    .where('status', 'in', ['queued', 'running', 'paused', 'blocked'])
    .orderBy('created_at', 'desc')
    .executeTakeFirst()
  if (run?.kind === 'spec') await moveTask(trx, taskId, 'drop_draft', await moveFacts(trx, taskId))
  else await moveTask(trx, taskId, 'cancel', await moveFacts(trx, taskId))
  if (run === undefined) return
  await stopHelps(trx, { runId: run.id }, now)
  await publish(trx, { topic: 'help.updated', taskId })
  const reason = 'cancelled by the owner'
  // A start still queued never began: it ends here. A running run is stopped by its runner,
  // which learns of it in its next heartbeat and reports the run's end itself. A run that
  // holds no process — paused, blocked, or answered but not yet resumed — leaves a worktree
  // behind, which the runner removes when it claims the cleanup.
  if (run.status === 'queued' && run.pending === null) {
    await trx
      .updateTable('runs')
      .set({ status: 'cancelled', ended_at: now, queued_at: null, failure_reason: reason })
      .where('id', '=', run.id)
      .execute()
    await endRunWithFailure(trx, run.id, plainFailure('cancelled', reason), null, now)
    return
  }
  if (run.status === 'running') {
    await trx
      .updateTable('runs')
      .set({ cancel_requested: true, failure_reason: reason })
      .where('id', '=', run.id)
      .execute()
    return
  }
  await trx
    .updateTable('runs')
    .set({
      status: 'cancelled',
      ended_at: now,
      failure_reason: reason,
      pending: 'cleanup',
      queued_at: now,
      resume_message: null,
    })
    .where('id', '=', run.id)
    .execute()
  await endRunWithFailure(trx, run.id, plainFailure('cancelled', reason), null, now)
  await trx
    .updateTable('approval_requests')
    .set({ status: 'withdrawn' })
    .where('run_id', '=', run.id)
    .where('status', 'in', ['open', 'expired'])
    .execute()
  await publish(trx, { topic: 'run.queued', runId: run.id })
}

/**
 * Re-run's work, in the transaction given: Failed to Ready, then a queued delivery run with the
 * owner's note and, for `keep`, a copy of the plan to keep.
 */
export async function rerunCard(
  trx: Transaction<Database>,
  taskId: string,
  plan: 'keep' | 'again',
  givenNote: string | null,
  now: Date,
  startedBy: string | null = null,
): Promise<void> {
  const note = givenNote === null || blank(givenNote) ? null : givenNote.trim()
  await moveTask(trx, taskId, 'rerun')
  const spec = await trx
    .selectFrom('specs')
    .select('version')
    .where('task_id', '=', taskId)
    .where('status', '=', 'approved')
    .orderBy('version', 'desc')
    .executeTakeFirst()
  if (spec === undefined) throw new ConflictError('This task has no approved spec to run')
  // Read before the new run exists: the plan to keep comes from the runs before it.
  const kept = plan === 'keep' ? await planToKeepFor(trx, taskId) : undefined
  if (plan === 'keep' && kept === undefined)
    throw new ConflictError('This task has no accepted plan to keep', { reason: 'no_plan' })
  const runId = await queueDeliveryRun(trx, taskId, spec.version, now, startedBy)
  if (note !== null) await trx.updateTable('runs').set({ note }).where('id', '=', runId).execute()
  if (kept === undefined) return
  const source = await trx
    .selectFrom('artifacts')
    .select(['body_md', 'data'])
    .where('id', '=', kept.id)
    .executeTakeFirstOrThrow()
  await trx
    .insertInto('artifacts')
    .values({
      run_id: runId,
      phase_id: null,
      kind: 'plan',
      body_md: source.body_md,
      data: JSON.stringify(source.data),
      copied_from_run: kept.runNumber,
    })
    .execute()
}

/**
 * Send back's work, in the transaction given: Review to Ready, then a queued delivery run that
 * continues the latest one on its branch and pull request, holding a copy of that run's plan.
 */
export async function sendBackCard(
  trx: Transaction<Database>,
  taskId: string,
  givenNote: string,
  now: Date,
  startedBy: string | null = null,
): Promise<void> {
  const note = givenNote.trim()
  await moveTask(trx, taskId, 'send_back')
  const continued = await trx
    .selectFrom('runs')
    .select(['id', 'number', 'branch', 'pr_number', 'pr_url'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (continued === undefined || continued.pr_number === null || continued.branch === null)
    throw new ConflictError('The latest run has no pull request to continue', {
      reason: 'no_pull_request',
    })
  const spec = await trx
    .selectFrom('specs')
    .select('version')
    .where('task_id', '=', taskId)
    .where('status', '=', 'approved')
    .orderBy('version', 'desc')
    .executeTakeFirst()
  if (spec === undefined) throw new ConflictError('This task has no approved spec to run')
  const plan = await trx
    .selectFrom('artifacts')
    .select(['body_md', 'data'])
    .where('run_id', '=', continued.id)
    .where('kind', '=', 'plan')
    .orderBy('created_at', 'desc')
    .executeTakeFirst()
  if (plan === undefined)
    throw new ConflictError('The latest run has no accepted plan to keep', { reason: 'no_plan' })
  const runId = await queueDeliveryRun(trx, taskId, spec.version, now, startedBy)
  await trx
    .updateTable('runs')
    .set({
      note,
      branch: continued.branch,
      pr_number: continued.pr_number,
      pr_url: continued.pr_url,
      continues_run: continued.number,
    })
    .where('id', '=', runId)
    .execute()
  await trx
    .insertInto('artifacts')
    .values({
      run_id: runId,
      phase_id: null,
      kind: 'plan',
      body_md: plan.body_md,
      data: JSON.stringify(plan.data),
      copied_from_run: continued.number,
    })
    .execute()
}

/**
 * Start run: an idle Ready card gets one delivery run of its latest approved version; the card
 * stays in Ready, for the runner's claim to move. The task row is locked first, so a second
 * Start run waits and then finds the run this one queued.
 */
async function startRun(
  trx: Transaction<Database>,
  taskId: string,
  now: Date,
  startedBy: string | null,
): Promise<void> {
  const task = await trx
    .selectFrom('tasks')
    .select('state')
    .where('id', '=', taskId)
    .forUpdate()
    .executeTakeFirst()
  if (task === undefined) throw new NotFoundError('No such task')
  if (task.state !== 'ready')
    throw new ConflictError(`A run cannot start from ${task.state}`, { state: task.state })
  await lockProjectOfTask(trx, taskId)
  const active = await trx
    .selectFrom('runs')
    .select('id')
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .where('status', 'in', ['queued', 'running', 'paused', 'blocked'])
    .executeTakeFirst()
  if (active !== undefined)
    throw new ConflictError('This card already has a run', { reason: 'run_exists' })
  const spec = await trx
    .selectFrom('specs')
    .select('version')
    .where('task_id', '=', taskId)
    .where('status', '=', 'approved')
    .orderBy('version', 'desc')
    .executeTakeFirst()
  if (spec === undefined) throw new ConflictError('This task has no approved spec to run')
  await queueDeliveryRun(trx, taskId, spec.version, now, startedBy)
}

export async function performAction(
  db: Kysely<Database>,
  taskId: string,
  action: Action,
  now: Date,
  /** Re-run only: keep the plan of an earlier run or plan again, and the owner's note. */
  rerun: { plan: 'keep' | 'again'; note: string | null } = { plan: 'again', note: null },
  startedBy: string | null = null,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    if (action === 'cancel') {
      await cancel(trx, taskId, now)
      return
    }

    if (action === 'draft-spec') {
      // The move first: a card in the wrong state is a stale view (409), whatever it holds.
      await moveTask(trx, taskId, 'draft_spec')
      const task = await trx
        .selectFrom('tasks')
        .select('description_md')
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()
      if (blank(task.description_md))
        throw new ValidationError('The task has no description to draft from', {
          field: 'description_md',
        })
      await queueSpecRun(trx, taskId, { baseVersion: null, note: null }, now, startedBy)
      return
    }

    if (action === 'start-run') {
      await startRun(trx, taskId, now, startedBy)
      return
    }

    if (action === 'resume') {
      await resumeBlocked(trx, taskId, now)
      return
    }

    await rerunCard(trx, taskId, rerun.plan, rerun.note, now, startedBy)
  })
}

/**
 * The owner's Resume, and the sweeper's at a refusal's reset: the card moves, and the blocked run
 * is queued to continue from its checkpoint. With `only`, the run must still be that blocked run,
 * holding that `resumes_at`; otherwise nothing changes and false is returned.
 */
export async function resumeBlocked(
  trx: Transaction<Database>,
  taskId: string,
  now: Date,
  only?: { runId: string; resumesAt: string },
): Promise<boolean> {
  const run = await trx
    .selectFrom('runs')
    .select(['id', 'block', 'checkpoint'])
    .where('task_id', '=', taskId)
    .where('kind', 'in', ['spec', 'delivery'])
    .where('status', '=', 'blocked')
    .orderBy('created_at', 'desc')
    .forUpdate()
    .executeTakeFirst()
  if (only !== undefined && (run?.id !== only.runId || run.block?.resumes_at !== only.resumesAt))
    return false
  const facts = await moveFacts(trx, taskId)
  // The owner may have moved the card on before the block arrived: the sweeper then leaves the
  // run be, where the owner's Resume is told why it cannot.
  if (only !== undefined) {
    const task = await trx
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .executeTakeFirst()
    if (task === undefined || nextState(task.state, 'resume', facts) === undefined) return false
  }
  await moveTask(trx, taskId, 'resume', facts)
  // An expired question is answered, not resumed past: the agent would decide it itself.
  if (run === undefined || run.block?.cause === 'approval_expired')
    throw new ConflictError('This card is waiting on a question; answer it to go on', {
      reason: 'approval_expired',
    })
  if (run.checkpoint === null)
    throw new ConflictError('This run left no checkpoint to resume from', {
      reason: 'no_checkpoint',
    })
  // A command that does not exist is the one thing a run's fixed command may change for.
  const refixed =
    run.block?.cause === 'cannot_run' && run.block.missing === 'command'
      ? { test_command: await chosenCommand(trx, taskId) }
      : {}
  await trx
    .updateTable('runs')
    .set({
      status: 'queued',
      pending: 'resume',
      queued_at: now,
      resume_message: INTERRUPTED,
      block: null,
      ...refixed,
    })
    .where('id', '=', run.id)
    .execute()
  await publish(trx, { topic: 'run.queued', runId: run.id })
  return true
}

/** Redraft: the latest version goes back to the spec-writer with the owner's note (§4). */
export async function redraft(
  db: Kysely<Database>,
  taskId: string,
  note: string,
  now: Date,
  startedBy: string | null = null,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await moveTask(trx, taskId, 'redraft')
    if (blank(note)) throw new ValidationError('Say what to change', { field: 'note' })
    const latest = await trx
      .selectFrom('specs')
      .select('version')
      .where('task_id', '=', taskId)
      .orderBy('version', 'desc')
      .executeTakeFirst()
    if (latest === undefined) throw new ConflictError('This task has no spec to redraft')
    await queueSpecRun(
      trx,
      taskId,
      { baseVersion: latest.version, note: note.trim() },
      now,
      startedBy,
    )
  })
}

/**
 * The title actions leave the card where it is: they lock the task row, so a move or a second
 * action waits, and refuse a card outside Backlog and Spec review.
 */
async function lockForTitle(
  trx: Transaction<Database>,
  taskId: string,
  what: 'title' | 'description' = 'title',
): Promise<void> {
  const task = await trx
    .selectFrom('tasks')
    .select('state')
    .where('id', '=', taskId)
    .forUpdate()
    .executeTakeFirst()
  if (task === undefined) throw new NotFoundError('No such task')
  if (!DESCRIBABLE.includes(task.state))
    throw new ConflictError(`The ${what} is fixed in ${task.state}`, { state: task.state })
}

/** Rephrase title: a title run, queued; the card does not move. */
export async function rephraseTitle(
  db: Kysely<Database>,
  taskId: string,
  now: Date,
  startedBy: string | null = null,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await lockForTitle(trx, taskId)
    await lockProjectOfTask(trx, taskId)
    const runs = await trx
      .selectFrom('runs')
      .select(['status'])
      .where('task_id', '=', taskId)
      .where('kind', '=', 'title')
      .execute()
    if (runs.some((run) => run.status === 'queued' || run.status === 'running'))
      throw new ConflictError('A title is already being suggested', { reason: 'title_working' })
    const run = await trx
      .insertInto('runs')
      .values({
        task_id: taskId,
        kind: 'title',
        number: runs.length + 1,
        status: 'queued',
        queued_at: now,
        started_by: startedBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await publish(trx, { topic: 'run.queued', runId: run.id })
    await publish(trx, { topic: 'task.updated', taskId })
  })
}

/** Stop: a queued title run ends at once; a running one is stopped by its runner. */
export async function stopTitle(db: Kysely<Database>, taskId: string, now: Date): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const task = await trx
      .selectFrom('tasks')
      .select('id')
      .where('id', '=', taskId)
      .forUpdate()
      .executeTakeFirst()
    if (task === undefined) throw new NotFoundError('No such task')
    const run = await trx
      .selectFrom('runs')
      .select(['id', 'status'])
      .where('task_id', '=', taskId)
      .where('kind', '=', 'title')
      .where('status', 'in', ['queued', 'running'])
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    if (run === undefined) throw new ConflictError('No title is being suggested')
    const reason = 'cancelled by the owner'
    await trx
      .updateTable('runs')
      .set(
        run.status === 'queued'
          ? { status: 'cancelled', ended_at: now, queued_at: null, failure_reason: reason }
          : { cancel_requested: true, failure_reason: reason },
      )
      .where('id', '=', run.id)
      .execute()
    await publish(trx, { topic: 'task.updated', taskId })
  })
}

/** Accept: the title becomes the given text (the suggestion as edited); the suggestion is decided. */
export async function decideTitle(
  db: Kysely<Database>,
  taskId: string,
  decision: { accept: string } | 'discard',
): Promise<void> {
  if (decision !== 'discard' && blank(decision.accept))
    throw new ValidationError('Enter a title', { field: 'title' })
  await db.transaction().execute(async (trx) => {
    await lockForTitle(trx, taskId)
    const run = await latestTitleRun(trx, taskId)
    if (
      run === undefined ||
      run.status !== 'succeeded' ||
      run.artifact_id === null ||
      run.suggestion === null ||
      run.suggestion.decision !== null
    )
      throw new ConflictError('There is no suggested title to decide', { reason: 'no_suggestion' })
    const decided = decision === 'discard' ? 'discarded' : 'accepted'
    await trx
      .updateTable('artifacts')
      .set({ data: JSON.stringify({ ...run.suggestion, decision: decided }) })
      .where('id', '=', run.artifact_id)
      .execute()
    if (decision !== 'discard')
      await trx
        .updateTable('tasks')
        .set({ title: decision.accept.trim(), updated_at: new Date() })
        .where('id', '=', taskId)
        .execute()
    await publish(trx, { topic: 'task.updated', taskId })
  })
}

/**
 * Rephrase: a rephrase run, queued, reading the description as it stands; the card does not
 * move. It replaces the task's pending suggestion, which was written from an older text.
 */
export async function rephraseDescription(
  db: Kysely<Database>,
  taskId: string,
  now: Date,
  startedBy: string | null = null,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await lockForTitle(trx, taskId, 'description')
    await lockProjectOfTask(trx, taskId)
    const runs = await trx
      .selectFrom('runs')
      .select(['status'])
      .where('task_id', '=', taskId)
      .where('kind', '=', 'rephrase')
      .execute()
    if (runs.some((run) => run.status === 'queued' || run.status === 'running'))
      throw new ConflictError('The description is already being rephrased', {
        reason: 'rephrasing',
      })
    const task = await trx
      .selectFrom('tasks')
      .select('description_md')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    if (blank(task.description_md))
      throw new ValidationError('The task has no description to rephrase', {
        field: 'description_md',
      })
    await trx
      .updateTable('runs')
      .set({ suggestion_status: 'replaced', suggestion_decided_at: now })
      .where('task_id', '=', taskId)
      .where('kind', '=', 'rephrase')
      .where('suggestion_status', '=', 'pending')
      .execute()
    const run = await trx
      .insertInto('runs')
      .values({
        task_id: taskId,
        kind: 'rephrase',
        number: runs.length + 1,
        base_md: task.description_md,
        status: 'queued',
        queued_at: now,
        started_by: startedBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await publish(trx, { topic: 'run.queued', runId: run.id })
    await publish(trx, { topic: 'task.updated', taskId })
  })
}

/** Cancel rephrase: a queued run ends at once; a running one is stopped by its runner. */
export async function cancelRephrase(
  db: Kysely<Database>,
  taskId: string,
  now: Date,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const task = await trx
      .selectFrom('tasks')
      .select('id')
      .where('id', '=', taskId)
      .forUpdate()
      .executeTakeFirst()
    if (task === undefined) throw new NotFoundError('No such task')
    const run = await trx
      .selectFrom('runs')
      .select(['id', 'status'])
      .where('task_id', '=', taskId)
      .where('kind', '=', 'rephrase')
      .where('status', 'in', ['queued', 'running'])
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    if (run === undefined) throw new ConflictError('The description is not being rephrased')
    const reason = 'cancelled by the owner'
    await trx
      .updateTable('runs')
      .set(
        run.status === 'queued'
          ? { status: 'cancelled', ended_at: now, queued_at: null, failure_reason: reason }
          : { cancel_requested: true, failure_reason: reason },
      )
      .where('id', '=', run.id)
      .execute()
    await publish(trx, { topic: 'task.updated', taskId })
  })
}

/**
 * Accept: the description becomes the given text (the suggestion as shown, edited or not);
 * discard leaves it. Either decides the pending suggestion, in one transaction.
 */
export async function decideSuggestion(
  db: Kysely<Database>,
  taskId: string,
  decision: { accept: string } | 'discard',
  now: Date,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await lockForTitle(trx, taskId, 'description')
    const run = await trx
      .selectFrom('runs')
      .select('id')
      .where('task_id', '=', taskId)
      .where('kind', '=', 'rephrase')
      .where('suggestion_status', '=', 'pending')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    if (run === undefined)
      throw new ConflictError('There is no suggested description to decide', {
        reason: 'no_suggestion',
      })
    await trx
      .updateTable('runs')
      .set({
        suggestion_status: decision === 'discard' ? 'discarded' : 'accepted',
        suggestion_decided_at: now,
      })
      .where('id', '=', run.id)
      .execute()
    if (decision !== 'discard')
      await trx
        .updateTable('tasks')
        .set({ description_md: decision.accept, updated_at: now })
        .where('id', '=', taskId)
        .execute()
    await publish(trx, { topic: 'task.updated', taskId })
  })
}

/** The question an allowance the owner made at a block is recorded under. */
export const ALLOW_FILES_QUESTION = 'Files the owner allowed while the run was blocked at tests'

/** The longest path an allowance names. */
const ALLOW_PATH_LIMIT = 300

/**
 * Allow files: at a delivery block `step_failed` at `tests`, the owner names paths the run may
 * change. They are recorded as one out-of-plan request, already answered `allow`, so every later
 * claim of the run carries them. The block, the card and the checkpoint stay as they are.
 */
export async function allowFiles(
  db: Kysely<Database>,
  taskId: string,
  files: string[],
  now: Date,
  /** Whether the server can look in the run's worktree: a hosted board's is on its runner. */
  readsWorktree = true,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const task = await trx
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .forUpdate()
      .executeTakeFirst()
    if (task === undefined) throw new NotFoundError('No such task')
    const run = await trx
      .selectFrom('runs')
      .select(['id', 'kind', 'status', 'block', 'worktree_path'])
      .where('task_id', '=', taskId)
      .where('kind', 'in', ['spec', 'delivery'])
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    const block = (run?.block ?? null) as { cause?: string; stage?: string | null } | null
    if (
      task.state !== 'blocked' ||
      run === undefined ||
      run.kind !== 'delivery' ||
      run.status !== 'blocked' ||
      block?.cause !== 'step_failed' ||
      block.stage !== 'tests'
    )
      throw new ConflictError('Files can be allowed only while the run is blocked at tests')

    const entries = [...new Set(files.map((file) => file.trim()))]
    const directories = directoriesAmong(readsWorktree ? run.worktree_path : null, entries)
    for (const path of entries) {
      const reason =
        path.length > ALLOW_PATH_LIMIT
          ? 'too_long'
          : allowPathReason(path, (p) => directories.has(p))
      if (reason !== null)
        throw new ValidationError(`${path}: ${reason}`, { field: 'files', path, reason })
    }
    await trx
      .insertInto('approval_requests')
      .values({
        run_id: run.id,
        phase_id: null,
        kind: 'out_of_plan',
        question: ALLOW_FILES_QUESTION,
        options: '[]',
        recommendation: null,
        context_md: null,
        status: 'answered',
        answer: JSON.stringify({ option_id: 'allow' }),
        checkpoint: null,
        files: JSON.stringify(entries),
        created_at: now,
        answered_at: now,
      })
      .execute()
    await publish(trx, { topic: 'task.updated', taskId })
  })
}
