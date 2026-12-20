import { memberRole } from '../auth/access.js'
import { NO_REQUESTER, type Requester } from '../auth/requester.js'
import type { Kysely, Transaction } from 'kysely'
import type { Database, ProposalKind } from '../../db/schema.js'
import { publish, publishIdeasUpdated } from '../../shared/bus.js'
import { normalisePlatforms, type Platform } from '../../shared/platforms.js'
import { ConflictError, NotFoundError } from '../../shared/errors.js'
import type { ProposalOutcome } from '../../shared/vocabulary.js'
import { settleHelps, settleProjectHelps } from '../approvals/help.service.js'
import { openApproval } from '../approvals/approval.service.js'
import { TaskRepository } from '../tasks/task.repository.js'
import { moveFacts, moveTask } from '../tasks/task.moves.js'
import { ideasOf, proposalsOf, type ProposalView } from './proposal.repository.js'
import {
  DESCRIPTION_LIMIT,
  PROPOSAL_CAP,
  descriptionLength,
  filedDescription,
  offeredVariants,
  proposedByLine,
  proposedSummary,
  resumeText,
  runLabel,
  sameTitle,
  settledSummary,
  VARIANT_LABELS,
} from './proposal.rules.js'

const outcomeWord = (outcome: ProposalOutcome | null): string =>
  outcome === null
    ? 'open'
    : outcome === 'file'
      ? 'filed'
      : outcome === 'workaround'
        ? 'filed with workaround'
        : outcome === 'wait'
          ? 'waiting'
          : 'dismissed'

/** A proposal the board will not take; the reply to the agent is the message. */
export class ProposalRefused extends Error {}

export interface ProposeInput {
  runId: string
  /** Null on an ideas run, whose proposals hang off a project and pause nothing. */
  taskId: string | null
  phaseId: string
  agent: string | null
  targetProjectId: string
  title: string
  proposalKind: ProposalKind
  description_md: string
  related: boolean
  bearing_md: string | null
  workaround_md: string | null
  platforms?: readonly Platform[]
}

export interface SettleHooks {
  beforeCommit?: (trx: Transaction<Database>) => Promise<void>
}

export interface Proposed {
  id: string
  paused: boolean
}

/** Where a proposal came from: the task's key, or the project's key for an ideas run. */
async function originOf(
  trx: Transaction<Database>,
  taskId: string | null,
  runId: string,
): Promise<{ key: string; kind: string; runNumber: number; projectId: string }> {
  if (taskId === null) {
    const run = await trx
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select(['projects.key', 'projects.id', 'runs.kind', 'runs.number as run_number'])
      .where('runs.id', '=', runId)
      .executeTakeFirstOrThrow()
    return { key: run.key, kind: run.kind, runNumber: run.run_number, projectId: run.id }
  }
  const row = await trx
    .selectFrom('tasks')
    .innerJoin('projects', 'projects.id', 'tasks.project_id')
    .innerJoin('runs', 'runs.task_id', 'tasks.id')
    .select([
      'tasks.number',
      'projects.key',
      'projects.id',
      'runs.kind',
      'runs.number as run_number',
    ])
    .where('tasks.id', '=', taskId)
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow()
  return {
    key: `${row.key}-${row.number}`,
    kind: row.kind,
    runNumber: row.run_number,
    projectId: row.id,
  }
}

async function recordMessage(
  trx: Transaction<Database>,
  input: {
    runId: string
    phaseId: string | null
    agent: string | null
    ts: Date
    summary: string
    proposalId: string
    outcome: ProposalOutcome | null
  },
): Promise<void> {
  await trx
    .insertInto('events')
    .values({
      id: crypto.randomUUID(),
      run_id: input.runId,
      phase_id: input.phaseId,
      ts: input.ts,
      type: 'message',
      agent: input.agent,
      model: null,
      tool: null,
      target: null,
      status: null,
      duration_ms: null,
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      payload: JSON.stringify({
        declared: true,
        summary: input.summary,
        proposal: { id: input.proposalId, outcome: input.outcome },
      }),
    })
    .execute()
}

/**
 * Every lock of a proposal's transaction is taken in one order (R13): the proposal row, the
 * target project, the proposing task, the run. Cancel takes the task and the run in that order.
 */
async function lockProjectTaskRun(
  trx: Transaction<Database>,
  locks: { projectId?: string; taskId?: string | null; runId?: string },
): Promise<void> {
  if (locks.projectId !== undefined)
    await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', locks.projectId)
      .forNoKeyUpdate()
      .execute()
  if (locks.taskId != null)
    await trx.selectFrom('tasks').select('id').where('id', '=', locks.taskId).forUpdate().execute()
  if (locks.runId !== undefined)
    await trx.selectFrom('runs').select('id').where('id', '=', locks.runId).forUpdate().execute()
}

export class ProposalService {
  private readonly tasks: TaskRepository

  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date,
  ) {
    this.tasks = new TaskRepository(db)
  }

  list(taskId: string): Promise<ProposalView[]> {
    return proposalsOf(this.db, taskId)
  }

  async listForTask(taskId: string): Promise<ProposalView[]> {
    const task = await this.db
      .selectFrom('tasks')
      .select('id')
      .where('id', '=', taskId)
      .executeTakeFirst()
    if (task === undefined) throw new NotFoundError('No such task')
    return proposalsOf(this.db, taskId)
  }

  /** Saves one proposal on the run; a related one also pauses it (R8, R11). */
  async propose(input: ProposeInput): Promise<Proposed> {
    const now = this.clock()
    return this.db.transaction().execute(async (trx) => {
      await lockProjectTaskRun(trx, {
        projectId: input.targetProjectId,
        taskId: input.taskId,
        runId: input.runId,
      })
      if (input.taskId === null && input.related)
        throw new ProposalRefused('An idea is always unrelated; nothing was saved.')
      const phase = await trx
        .selectFrom('phases')
        .select(['name', 'status'])
        .where('id', '=', input.phaseId)
        .where('run_id', '=', input.runId)
        .executeTakeFirst()
      if (phase?.status !== 'running')
        throw new ProposalRefused('No phase of this run is running; nothing was saved.')

      const { count } = await trx
        .selectFrom('proposals')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('run_id', '=', input.runId)
        .executeTakeFirstOrThrow()
      const made = Number(count)
      if (made >= PROPOSAL_CAP)
        throw new ProposalRefused(
          `A run can make at most ${PROPOSAL_CAP} proposals and this one has reached the cap of ${PROPOSAL_CAP}. List your remaining findings and improvements in your report or summary instead.`,
        )

      const where = await originOf(trx, input.taskId, input.runId)
      const length = descriptionLength(input.description_md, {
        taskKey: where.key,
        kind: where.kind,
        proposalKind: input.proposalKind,
        runNumber: where.runNumber,
        phase: phase.name,
      })
      if (length > DESCRIPTION_LIMIT)
        throw new ProposalRefused(
          `description_md would be ${length} characters with the proposed-by line; the limit is ${DESCRIPTION_LIMIT}.`,
        )

      await this.refuseDuplicate(trx, input)

      let approvalId: string | null = null
      const proposalId = crypto.randomUUID()
      if (input.related) {
        const offered = offeredVariants({
          related: true,
          hasWorkaround: input.workaround_md !== null,
          approval: 'open',
        })
        const opened = await openApproval(
          trx,
          {
            runId: input.runId,
            taskId: input.taskId as string,
            phaseId: input.phaseId,
            kind: 'proposal',
            question: input.title,
            options: offered.map((id) => ({ id, label: VARIANT_LABELS[id] })),
            context_md: input.bearing_md,
          },
          now,
          { recordEvent: true },
        )
        approvalId = opened.id
      }
      await trx
        .insertInto('proposals')
        .values({
          id: proposalId,
          run_id: input.runId,
          phase_id: input.phaseId,
          task_id: input.taskId,
          project_id: input.targetProjectId,
          number: made + 1,
          title: input.title,
          description_md: input.description_md,
          kind: input.proposalKind,
          related: input.related,
          bearing_md: input.bearing_md,
          workaround_md: input.workaround_md,
          platforms: normalisePlatforms(input.platforms ?? []),
          approval_id: approvalId,
          created_at: now,
        })
        .execute()
      await recordMessage(trx, {
        runId: input.runId,
        phaseId: input.phaseId,
        agent: input.agent,
        ts: now,
        summary: proposedSummary(input.title),
        proposalId,
        outcome: null,
      })
      if (input.taskId === null) await publishIdeasUpdated(trx, where.projectId)
      else await publish(trx, { topic: 'run.event', runId: input.runId, taskId: input.taskId })
      return { id: proposalId, paused: input.related }
    })
  }

  private async refuseDuplicate(trx: Transaction<Database>, input: ProposeInput): Promise<void> {
    const lowered = input.title.trim().toLowerCase()
    const task = await trx
      .selectFrom('tasks')
      .innerJoin('projects', 'projects.id', 'tasks.project_id')
      .select(['tasks.number', 'tasks.state', 'projects.key'])
      .where('tasks.project_id', '=', input.targetProjectId)
      .where((eb) => eb(eb.fn('lower', [eb.fn('btrim', ['tasks.title'])]), '=', lowered))
      .executeTakeFirst()
    if (task !== undefined)
      throw new ProposalRefused(
        `${task.key}-${task.number} (${task.state}) already has the title "${input.title}". Do not propose it again.`,
      )
    const proposals = await trx
      .selectFrom('proposals')
      .innerJoin('runs', 'runs.id', 'proposals.run_id')
      .leftJoin('tasks', 'tasks.id', 'runs.task_id')
      .leftJoin('projects', 'projects.id', 'tasks.project_id')
      .select([
        'proposals.title',
        'proposals.outcome',
        'proposals.run_id',
        'runs.kind',
        'runs.number as run_number',
        'tasks.number',
        'projects.key',
      ])
      .where('proposals.project_id', '=', input.targetProjectId)
      .where((eb) => eb(eb.fn('lower', [eb.fn('btrim', ['proposals.title'])]), '=', lowered))
      .where((eb) =>
        eb.or([eb('proposals.run_id', '=', input.runId), eb('proposals.outcome', 'is', null)]),
      )
      .execute()
    const hit = proposals.find((row) => sameTitle(row.title, input.title))
    if (hit === undefined) return
    const label = runLabel(hit.kind, hit.run_number)
    const who =
      hit.run_id === input.runId || hit.number === null
        ? label
        : `${hit.key}-${hit.number}, ${label}`
    throw new ProposalRefused(
      `The proposal "${hit.title}" (${outcomeWord(hit.outcome)}) of ${who} already has this title. Do not propose it again.`,
    )
  }

  /** Settles one proposal of a task in one transaction (R12–R16). */
  settle(
    taskId: string,
    proposalId: string,
    variant: ProposalOutcome,
    hooks: SettleHooks = {},
    requester: Requester = NO_REQUESTER,
  ): Promise<ProposalView> {
    return this.settleIn({ taskId }, proposalId, variant, hooks, requester)
  }

  /** Settles one idea of a project's ideas run in one transaction; an idea makes no task move. */
  settleIdea(
    projectId: string,
    proposalId: string,
    variant: ProposalOutcome,
    hooks: SettleHooks = {},
    requester: Requester = NO_REQUESTER,
  ): Promise<ProposalView> {
    return this.settleIn({ projectId }, proposalId, variant, hooks, requester)
  }

  private async settleIn(
    scope: { taskId: string } | { projectId: string },
    proposalId: string,
    variant: ProposalOutcome,
    hooks: SettleHooks,
    requester: Requester,
  ): Promise<ProposalView> {
    const now = this.clock()
    await this.db.transaction().execute(async (trx) => {
      const found = await trx
        .selectFrom('proposals')
        .selectAll()
        .where('id', '=', proposalId)
        .where((eb) =>
          'taskId' in scope ? eb('task_id', '=', scope.taskId) : eb('task_id', 'is', null),
        )
        .forUpdate()
        .executeTakeFirst()
      // An idea is the project's only when its run is an ideas run of that project.
      const own =
        found === undefined || 'taskId' in scope
          ? true
          : (await trx
              .selectFrom('runs')
              .select('id')
              .where('id', '=', found.run_id)
              .where('project_id', '=', scope.projectId)
              .where('kind', '=', 'ideas')
              .executeTakeFirst()) !== undefined
      const proposal = own ? found : undefined
      if (proposal === undefined) throw new NotFoundError('No such proposal')
      if (proposal.outcome !== null)
        throw new ConflictError('This proposal is settled already', { reason: 'settled' })

      const files = variant === 'file' || variant === 'workaround'
      // In hosted mode a task is filed only into a project the requester belongs to; any other
      // is answered as a project that does not exist.
      if (files && requester.scopedTo !== undefined) {
        const target = await trx
          .selectFrom('projects')
          .select('key')
          .where('id', '=', proposal.project_id)
          .executeTakeFirstOrThrow()
        if ((await memberRole(trx, proposal.project_id, requester.scopedTo)) === undefined) {
          throw new NotFoundError(`No project ${target.key}`)
        }
      }
      await lockProjectTaskRun(trx, {
        ...(files ? { projectId: proposal.project_id } : {}),
        ...(proposal.related ? { taskId: proposal.task_id, runId: proposal.run_id } : {}),
      })

      const approval =
        proposal.approval_id === null
          ? null
          : await trx
              .selectFrom('approval_requests')
              .select(['id', 'status'])
              .where('id', '=', proposal.approval_id)
              .executeTakeFirstOrThrow()
      const offered = offeredVariants({
        related: proposal.related,
        hasWorkaround: proposal.workaround_md !== null,
        approval: (approval?.status ?? null) as
          'open' | 'expired' | 'withdrawn' | 'answered' | null,
      })
      if (!offered.includes(variant))
        throw new ConflictError(`${variant} is not offered for this proposal`, {
          reason: 'not_offered',
        })

      const phase =
        proposal.phase_id === null
          ? { name: '' }
          : await trx
              .selectFrom('phases')
              .select('name')
              .where('id', '=', proposal.phase_id)
              .executeTakeFirstOrThrow()
      const origin = await originOf(trx, proposal.task_id, proposal.run_id)

      let filed: { id: string; key: string } | null = null
      if (files) {
        const lowered = proposal.title.trim().toLowerCase()
        const clash = await trx
          .selectFrom('tasks')
          .innerJoin('projects', 'projects.id', 'tasks.project_id')
          .select(['tasks.number', 'tasks.state', 'tasks.title', 'projects.key'])
          .where('tasks.project_id', '=', proposal.project_id)
          .where((eb) => eb(eb.fn('lower', [eb.fn('btrim', ['tasks.title'])]), '=', lowered))
          .execute()
        const same = clash.find((row) => sameTitle(row.title, proposal.title))
        if (same !== undefined)
          throw new ConflictError(
            `${same.key}-${same.number} (${same.state}) already has this title`,
            { reason: 'duplicate', key: `${same.key}-${same.number}`, state: same.state },
          )
        const line = proposedByLine({
          taskKey: origin.key,
          kind: origin.kind,
          proposalKind: proposal.kind,
          runNumber: origin.runNumber,
          phase: phase.name,
          outcome: variant,
        })
        const id = await this.tasks.insert(
          proposal.project_id,
          {
            title: proposal.title.trim(),
            description_md: filedDescription(proposal.description_md, line),
            platforms: proposal.platforms,
            createdBy: requester.userId,
          },
          trx,
        )
        const row = await trx
          .selectFrom('tasks')
          .innerJoin('projects', 'projects.id', 'tasks.project_id')
          .select(['tasks.number', 'projects.key'])
          .where('tasks.id', '=', id)
          .executeTakeFirstOrThrow()
        filed = { id, key: `${row.key}-${row.number}` }
        await publish(trx, { topic: 'task.updated', taskId: id })
      }

      await trx
        .updateTable('proposals')
        .set({ outcome: variant, filed_task_id: filed?.id ?? null, settled_at: now })
        .where('id', '=', proposalId)
        .execute()
      await recordMessage(trx, {
        runId: proposal.run_id,
        phaseId: proposal.phase_id,
        agent: null,
        ts: now,
        summary: settledSummary(variant, filed?.key ?? null, proposal.title),
        proposalId,
        outcome: variant,
      })

      if (proposal.task_id === null) {
        // An idea has no task to move and no run to resume.
        await settleProjectHelps(trx, origin.projectId, now)
        await publishIdeasUpdated(trx, origin.projectId)
        await hooks.beforeCommit?.(trx)
        return
      }
      if (proposal.related && approval !== null && ['open', 'expired'].includes(approval.status)) {
        await trx
          .updateTable('approval_requests')
          .set({
            status: 'answered',
            answer: JSON.stringify({ option_id: variant }),
            answered_at: now,
          })
          .where('id', '=', approval.id)
          .execute()
        await trx
          .insertInto('events')
          .values({
            id: crypto.randomUUID(),
            run_id: proposal.run_id,
            phase_id: proposal.phase_id,
            ts: now,
            type: 'approval_answered',
            agent: null,
            model: null,
            tool: null,
            target: null,
            status: null,
            duration_ms: null,
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            payload: JSON.stringify({ approval_id: approval.id, option_id: variant }),
          })
          .execute()
        await moveTask(trx, proposal.task_id, 'answer', await moveFacts(trx, proposal.task_id))
        await trx
          .updateTable('runs')
          .set({
            status: 'queued',
            pending: 'resume',
            queued_at: now,
            resume_message: resumeText({
              outcome: variant as 'file' | 'workaround' | 'dismiss',
              key: filed?.key ?? null,
              title: proposal.title,
              phase: phase.name,
              workaround: proposal.workaround_md,
            }),
            block: null,
          })
          .where('id', '=', proposal.run_id)
          .execute()
        await publish(trx, { topic: 'approval.answered', taskId: proposal.task_id })
        await publish(trx, { topic: 'run.queued', runId: proposal.run_id })
      }
      await settleHelps(trx, proposal.task_id, now)
      await publish(trx, { topic: 'run.event', runId: proposal.run_id, taskId: proposal.task_id })
      await publish(trx, { topic: 'task.updated', taskId: proposal.task_id })
      await hooks.beforeCommit?.(trx)
    })
    if ('taskId' in scope) {
      const settled = (await proposalsOf(this.db, scope.taskId)).find((v) => v.id === proposalId)
      if (settled === undefined) throw new NotFoundError('No such proposal')
      return settled
    }
    const settled = (await ideasOf(this.db, scope.projectId)).find((v) => v.id === proposalId)
    if (settled === undefined) throw new NotFoundError('No such proposal')
    return settled
  }
}
