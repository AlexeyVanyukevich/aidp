import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import { publish } from '../../shared/bus.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import type { SpecCriterion } from '../../shared/vocabulary.js'
import { lockProjectOfTask } from '../projects/project.repository.js'
import { moveTask } from '../tasks/task.moves.js'
import { parseSpec, type LintFinding } from './spec-parser.js'
import type { PrototypeRow, SpecRepository, SpecRow } from './spec.repository.js'

export interface SpecView {
  id: string
  version: number
  body_md: string
  status: SpecRow['status']
  approved_at: string | null
  approval_note: string | null
  lint: {
    requirements: string[]
    criteria: SpecCriterion[]
    open_questions: string[]
    findings: LintFinding[]
    approvable: boolean
  }
}

/** Whether Start the project made the task, whose spec must state its project commands. */
export async function isStartTask(
  db: Kysely<Database> | Transaction<Database>,
  taskId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('tasks')
    .select('start')
    .where('id', '=', taskId)
    .executeTakeFirst()
  return row?.start ?? false
}

export function toSpecView(row: SpecRow, start: boolean): SpecView {
  const parsed = parseSpec(row.body_md, { start })
  return {
    id: row.id,
    version: row.version,
    body_md: row.body_md,
    status: row.status,
    approved_at: row.approved_at?.toISOString() ?? null,
    approval_note: row.approval_note,
    lint: {
      requirements: parsed.requirements.map((r) => r.id),
      criteria: parsed.criteria,
      open_questions: parsed.openQuestions,
      findings: parsed.findings,
      approvable: parsed.approvable,
    },
  }
}

export async function queueDeliveryRun(
  trx: Transaction<Database>,
  taskId: string,
  specVersion: number,
  now: Date,
  startedBy: string | null = null,
): Promise<string> {
  await lockProjectOfTask(trx, taskId)
  const { count } = await trx
    .selectFrom('runs')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .executeTakeFirstOrThrow()
  const run = await trx
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'delivery',
      number: Number(count) + 1,
      spec_version: specVersion,
      status: 'queued',
      queued_at: now,
      started_by: startedBy,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await publish(trx, { topic: 'run.queued', runId: run.id })
  return run.id
}

/**
 * A spec run for the task: a first draft (`baseVersion` null) or a redraft of a version, with
 * the owner's note. Numbered among the task's drafts (slice 3 spec, §2).
 */
export async function queueSpecRun(
  trx: Transaction<Database>,
  taskId: string,
  draft: { baseVersion: number | null; note: string | null },
  now: Date,
  startedBy: string | null = null,
): Promise<string> {
  await lockProjectOfTask(trx, taskId)
  const { count } = await trx
    .selectFrom('runs')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('task_id', '=', taskId)
    .where('kind', '=', 'spec')
    .executeTakeFirstOrThrow()
  const run = await trx
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'spec',
      number: Number(count) + 1,
      spec_version: draft.baseVersion,
      note: draft.note,
      status: 'queued',
      queued_at: now,
      started_by: startedBy,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await publish(trx, { topic: 'run.queued', runId: run.id })
  return run.id
}

export class SpecService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly specs: SpecRepository,
    private readonly clock: () => Date,
  ) {}

  async list(taskId: string): Promise<SpecView[]> {
    const start = await isStartTask(this.db, taskId)
    return (await this.specs.list(taskId)).map((row) => toSpecView(row, start))
  }

  async prototype(specId: string): Promise<PrototypeRow> {
    const found = await this.specs.getPrototype(this.db, specId)
    if (found === undefined) throw new NotFoundError('This version has no prototype')
    return found
  }

  async save(taskId: string, body: string): Promise<SpecView> {
    const row = await this.db.transaction().execute(async (trx) => {
      await moveTask(trx, taskId, 'save_spec')
      return this.specs.insertVersion(trx, taskId, body)
    })
    return toSpecView(row, await isStartTask(this.db, taskId))
  }

  async approve(
    specId: string,
    note?: string,
    startedBy: string | null = null,
    queueRun = true,
  ): Promise<{ spec: SpecView; run_id: string | null }> {
    return this.db.transaction().execute(async (trx) => {
      const spec = await this.specs.get(trx, specId)
      if (spec === undefined) throw new NotFoundError('No such spec')
      if (spec.status !== 'draft') {
        throw new ConflictError(`This version is ${spec.status}; reload to see the latest`, {
          status: spec.status,
        })
      }
      const start = await isStartTask(trx, spec.task_id)
      const parsed = parseSpec(spec.body_md, { start })
      if (!parsed.approvable) {
        throw new ValidationError('The spec cannot be approved yet', {
          findings: parsed.findings,
          open_questions: parsed.openQuestions,
        })
      }
      await moveTask(trx, spec.task_id, 'approve')
      const at = this.clock()
      const kept = note?.trim() ?? ''
      const approvalNote = kept === '' ? null : kept
      await this.specs.approve(trx, spec.id, parsed.criteria, at, approvalNote)
      const runId = queueRun
        ? await queueDeliveryRun(trx, spec.task_id, spec.version, at, startedBy)
        : null
      return {
        spec: toSpecView(
          { ...spec, status: 'approved', approved_at: at, approval_note: approvalNote },
          start,
        ),
        run_id: runId,
      }
    })
  }
}
