import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import { settleHelps } from '../approvals/help.service.js'
import type { SpecCriterion } from '../../shared/vocabulary.js'

export interface SpecRow {
  id: string
  task_id: string
  version: number
  body_md: string
  status: 'draft' | 'approved' | 'superseded'
  approved_at: Date | null
  approval_note: string | null
}

export interface PrototypeRow {
  html: string
  states: string[]
  kit_gaps: string[]
}

type Db = Kysely<Database> | Transaction<Database>
const COLUMNS = [
  'id',
  'task_id',
  'version',
  'body_md',
  'status',
  'approved_at',
  'approval_note',
] as const

export class SpecRepository {
  constructor(private readonly db: Kysely<Database>) {}

  list(taskId: string): Promise<SpecRow[]> {
    return this.db
      .selectFrom('specs')
      .select(COLUMNS)
      .where('task_id', '=', taskId)
      .orderBy('version', 'desc')
      .execute()
  }

  get(db: Db, id: string): Promise<SpecRow | undefined> {
    return db
      .selectFrom('specs')
      .select(COLUMNS)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst()
  }

  async latestVersion(db: Db, taskId: string): Promise<number> {
    const row = await db
      .selectFrom('specs')
      .select((eb) => eb.fn.max('version').as('version'))
      .where('task_id', '=', taskId)
      .executeTakeFirst()
    return row?.version ?? 0
  }

  async insertVersion(db: Db, taskId: string, body: string): Promise<SpecRow> {
    // The task row first, as a move takes it, so a help cannot be created past `settleHelps`.
    await db.selectFrom('tasks').select('id').where('id', '=', taskId).forUpdate().execute()
    const version = (await this.latestVersion(db, taskId)) + 1
    await db
      .updateTable('specs')
      .set({ status: 'superseded' })
      .where('task_id', '=', taskId)
      .where('status', '=', 'draft')
      .execute()
    const row = await db
      .insertInto('specs')
      .values({
        task_id: taskId,
        version,
        body_md: body,
        status: 'draft',
        criteria: null,
        approved_at: null,
      })
      .returning(COLUMNS)
      .executeTakeFirstOrThrow()
    if (db.isTransaction) await settleHelps(db as Transaction<Database>, taskId, new Date())
    return row
  }

  /**
   * A spec run's save (slice 3 spec, §7): its first inserts the next version, superseding
   * earlier drafts as a hand save does; each later save rewrites that version.
   */
  async saveForRun(db: Db, taskId: string, runId: string, body: string): Promise<SpecRow> {
    const own = await db
      .updateTable('specs')
      .set({ body_md: body })
      .where('run_id', '=', runId)
      .where('status', '=', 'draft')
      .returning(COLUMNS)
      .executeTakeFirst()
    if (own !== undefined) return own
    const row = await this.insertVersion(db, taskId, body)
    await db.updateTable('specs').set({ run_id: runId }).where('id', '=', row.id).execute()
    return row
  }

  async approve(
    db: Db,
    id: string,
    criteria: SpecCriterion[],
    at: Date,
    note: string | null,
  ): Promise<void> {
    await db
      .updateTable('specs')
      .set({
        status: 'approved',
        criteria: JSON.stringify(criteria),
        approved_at: at,
        approval_note: note,
      })
      .where('id', '=', id)
      .execute()
  }

  /** The version a spec run wrote and still holds as its draft, if it has saved one. */
  async ownDraft(db: Db, runId: string): Promise<{ id: string; version: number } | undefined> {
    return db
      .selectFrom('specs')
      .select(['id', 'version'])
      .where('run_id', '=', runId)
      .where('status', '=', 'draft')
      .executeTakeFirst()
  }

  /** The version's one prototype, replacing the earlier. */
  async savePrototype(db: Db, specId: string, prototype: PrototypeRow): Promise<void> {
    const values = {
      html: prototype.html,
      states: JSON.stringify(prototype.states),
      kit_gaps: JSON.stringify(prototype.kit_gaps),
    }
    await db
      .insertInto('spec_prototypes')
      .values({ spec_id: specId, ...values })
      .onConflict((oc) => oc.column('spec_id').doUpdateSet(values))
      .execute()
  }

  async getPrototype(db: Db, specId: string): Promise<PrototypeRow | undefined> {
    return db
      .selectFrom('spec_prototypes')
      .select(['html', 'states', 'kit_gaps'])
      .where('spec_id', '=', specId)
      .executeTakeFirst()
  }

  /** The prototype of the task's latest version, with that version's number; null when none. */
  async latestPrototype(
    db: Db,
    taskId: string,
  ): Promise<{ version: number; prototype: PrototypeRow | null; previousHadOne: boolean } | null> {
    const latest = await db
      .selectFrom('specs')
      .select(['id', 'version'])
      .where('task_id', '=', taskId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (latest === undefined) return null
    const prototype = (await this.getPrototype(db, latest.id)) ?? null
    const previous = await db
      .selectFrom('specs')
      .innerJoin('spec_prototypes', 'spec_prototypes.spec_id', 'specs.id')
      .select('specs.id')
      .where('specs.task_id', '=', taskId)
      .where('specs.version', '=', latest.version - 1)
      .executeTakeFirst()
    return { version: latest.version, prototype, previousHadOne: previous !== undefined }
  }
}
