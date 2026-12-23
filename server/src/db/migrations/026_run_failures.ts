import { Kysely, sql } from 'kysely'

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '))

// Repeated here rather than imported, as in 001: a migration records what was applied.
const FAILURE_CAUSES = [
  'phase_failed',
  'verify_failed',
  'attempt_limit',
  'no_commit',
  'no_change',
  'test_command',
  'files_gate',
  'base_conflict',
  'build_stopped',
  'git_step',
  'start_failed',
  'board_refused',
  'worktree_gone',
  'pr_closed',
  'cancelled',
  'runner_lost',
  'other',
]
const STAGES = ['prepare', 'spec', 'rephrase', 'plan', 'build', 'tests', 'verify', 'push', 'pr']
const PHASE_NAMES = ['spec', 'plan', 'build', 'verify', 'title', 'help', 'rephrase', 'ideas']

// One row for each failure of a spec or delivery run: the one that ended it (final), and each
// round or block that went on (not final). `event_id` makes a replayed event write no second row.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('run_failures')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('run_id', 'uuid', (col) => col.notNull().references('runs.id').onDelete('cascade'))
    .addColumn('event_id', 'uuid', (col) => col.unique())
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('final', 'boolean', (col) => col.notNull())
    .addColumn('stage', 'text')
    .addColumn('phase', 'text')
    .addColumn('attempt', 'integer')
    .addColumn('phase_id', 'uuid', (col) => col.references('phases.id').onDelete('set null'))
    .addColumn('cause', 'text', (col) => col.notNull())
    .addColumn('reason', 'text', (col) => col.notNull())
    .addColumn('detail', 'jsonb')
    .addCheckConstraint('run_failures_cause_known', sql`cause in (${list(FAILURE_CAUSES)})`)
    .addCheckConstraint(
      'run_failures_stage_known',
      sql`stage is null or stage in (${list(STAGES)})`,
    )
    .addCheckConstraint(
      'run_failures_phase_known',
      sql`phase is null or phase in (${list(PHASE_NAMES)})`,
    )
    .addCheckConstraint('run_failures_reason_not_empty', sql`length(reason) > 0`)
    .execute()
  await db.schema.createIndex('run_failures_by_run').on('run_failures').column('run_id').execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('run_failures').execute()
}
