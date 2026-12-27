import { Kysely, sql } from 'kysely'

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '))

// Repeated here rather than imported, as in 001: a migration records what was applied.
const RUN_KINDS_BEFORE = ['spec', 'delivery', 'title', 'rephrase', 'help', 'ideas']
const RUN_KINDS = [...RUN_KINDS_BEFORE, 'mockup']
const RUN_PHASES_BEFORE = ['spec', 'plan', 'build', 'verify', 'title', 'rephrase', 'ideas']
const RUN_PHASES = [...RUN_PHASES_BEFORE, 'mockup']
const PHASE_NAMES_BEFORE = ['spec', 'plan', 'build', 'verify', 'title', 'help', 'rephrase', 'ideas']
const PHASE_NAMES = [...PHASE_NAMES_BEFORE, 'mockup']
const HELP_DECISIONS_BEFORE = [
  'question',
  'spec_review',
  'stopped_run',
  'mark_done',
  'proposal',
  'pull_request',
]
const HELP_DECISIONS = [...HELP_DECISIONS_BEFORE, 'mockup']

async function replaceCheck(
  db: Kysely<any>,
  table: string,
  name: string,
  condition: ReturnType<typeof sql>,
): Promise<void> {
  await sql`alter table ${sql.table(table)} drop constraint ${sql.ref(name)}`.execute(db)
  await sql`alter table ${sql.table(table)} add constraint ${sql.ref(name)}
    check (${condition})`.execute(db)
}

const phaseCurrent = (names: readonly string[]) =>
  sql`current_phase is null or current_phase in (${list(names)})`

const modeOfDecision = (withMockup: boolean) => sql`
  (decision = 'question' and mode in ('suggest', 'explain', 'suggest_all', 'review_plan'))
  or (decision = 'spec_review' and mode in ('review', 'restate'))
  or (decision = 'stopped_run' and mode = 'recommend')
  or (decision = 'mark_done' and mode = 'check')
  or (decision = 'proposal' and mode = 'advise')
  or (decision = 'pull_request' and mode = 'code_review')
  ${withMockup ? sql`or (decision = 'mockup' and mode = 'advise')` : sql``}`

// Mockups belong to a project, not a task: a mockup run has a project and no task, as an ideas
// run does. A kits run's focus note is kept in `mockup_note`.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('mockups')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (col) => col.notNull().references('projects.id'))
    .addColumn('number', 'integer', (col) => col.notNull())
    .addColumn('title', 'text', (col) => col.notNull())
    .addColumn('brief', 'text', (col) => col.notNull())
    .addColumn('kit', 'jsonb')
    .addColumn('state', 'text', (col) => col.notNull().defaultTo('open'))
    .addColumn('picked_variant_id', 'uuid')
    .addColumn('filed_task_id', 'uuid', (col) => col.references('tasks.id'))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('mockups_number_unique', ['project_id', 'number'])
    .addCheckConstraint('mockups_state_known', sql`state in ('open', 'kept', 'dismissed', 'filed')`)
    .execute()

  await db.schema
    .createTable('mockup_rounds')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('mockup_id', 'uuid', (col) => col.notNull().references('mockups.id'))
    .addColumn('number', 'integer', (col) => col.notNull())
    .addColumn('note', 'text')
    .addColumn('based_on_variant_id', 'uuid')
    .addColumn('run_id', 'uuid', (col) => col.references('runs.id'))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('mockup_rounds_number_unique', ['mockup_id', 'number'])
    .execute()

  await db.schema
    .createTable('mockup_variants')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('round_id', 'uuid', (col) => col.notNull().references('mockup_rounds.id'))
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('label', 'text', (col) => col.notNull())
    .addColumn('html', 'text', (col) => col.notNull())
    .addColumn('states', 'jsonb', (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn('kit_gaps', 'jsonb', (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn('approximates', 'boolean', (col) => col.notNull().defaultTo(false))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('mockup_variants_label_unique', ['round_id', 'label'])
    .execute()

  await sql`alter table mockups add constraint mockups_picked_variant_fk
    foreign key (picked_variant_id) references mockup_variants(id)`.execute(db)
  await sql`alter table mockup_rounds add constraint mockup_rounds_base_fk
    foreign key (based_on_variant_id) references mockup_variants(id)`.execute(db)

  await replaceCheck(db, 'runs', 'runs_kind_known', sql`kind in (${list(RUN_KINDS)})`)
  await replaceCheck(db, 'runs', 'runs_phase_known', phaseCurrent(RUN_PHASES))
  await replaceCheck(db, 'phases', 'phases_name_known', sql`name in (${list(PHASE_NAMES)})`)
  await replaceCheck(
    db,
    'helps',
    'helps_decision_known',
    sql`decision in (${list(HELP_DECISIONS)})`,
  )
  await replaceCheck(db, 'helps', 'helps_mode_of_decision', modeOfDecision(true))

  await sql`alter table runs add column mockup_request text`.execute(db)
  await sql`alter table runs add column mockup_note text`.execute(db)
  await sql`alter table runs add column mockup_round_id uuid references mockup_rounds(id)`.execute(
    db,
  )
  await sql`alter table runs drop constraint runs_project_kinds`.execute(db)
  await sql`alter table runs add constraint runs_project_kinds
    check ((project_id is null or kind in ('ideas', 'help', 'mockup'))
      and (kind not in ('ideas', 'mockup') or project_id is not null))`.execute(db)
  await sql`alter table runs add constraint runs_mockup_shape
    check ((kind = 'mockup') = (mockup_request is not null)
      and (mockup_request is null or mockup_request in ('kits', 'draw'))
      and (mockup_note is null
        or (mockup_request = 'kits' and char_length(btrim(mockup_note)) between 1 and 1000))
      and (mockup_round_id is null or mockup_request = 'draw'))`.execute(db)
  await sql`create unique index runs_mockup_in_flight on runs (project_id)
    where kind = 'mockup' and status in ('queued', 'running')`.execute(db)

  await db.schema
    .createTable('kit_suggestions')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('run_id', 'uuid', (col) => col.notNull().references('runs.id'))
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('registry', 'text')
    .addColumn('source', 'text', (col) => col.notNull())
    .addColumn('version', 'text')
    .addColumn('deprecated', 'text', (col) => col.notNull())
    .addColumn('deprecation_message', 'text')
    .addColumn('reason', 'text', (col) => col.notNull())
    .addColumn('adoption_cost', 'text', (col) => col.notNull())
    .addCheckConstraint(
      'kit_suggestions_deprecated_known',
      sql`deprecated in ('yes', 'no', 'not_reported')`,
    )
    .addCheckConstraint(
      'kit_suggestions_source_known',
      sql`source in ('project', 'linked', 'suggested')`,
    )
    .addCheckConstraint(
      'kit_suggestions_registry_known',
      sql`registry is null or registry in ('npm', 'pypi', 'crates')`,
    )
    .execute()

  await sql`alter table projects add column mockup_kit jsonb`.execute(db)
  await sql`alter table tasks add column mockup_id uuid references mockups(id)`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse rather than delete: a mockup and a mockup run carry pages, events and cost.
  const { rows } = await sql<{ n: string }>`select (
      (select count(*) from mockups)
      + (select count(*) from runs where kind = 'mockup'))::text as n`.execute(db)
  if (Number(rows[0]?.n ?? 0) > 0) {
    throw new Error('Cannot roll back 033: mockups or mockup runs exist, and would be lost.')
  }
  await sql`alter table tasks drop column mockup_id`.execute(db)
  await sql`alter table projects drop column mockup_kit`.execute(db)
  await db.schema.dropTable('kit_suggestions').execute()

  await sql`drop index runs_mockup_in_flight`.execute(db)
  await sql`alter table runs drop constraint runs_mockup_shape`.execute(db)
  await sql`alter table runs drop constraint runs_project_kinds`.execute(db)
  await sql`alter table runs add constraint runs_project_kinds
    check ((project_id is null or kind in ('ideas', 'help'))
      and (kind <> 'ideas' or project_id is not null))`.execute(db)
  await sql`alter table runs drop column mockup_round_id`.execute(db)
  await sql`alter table runs drop column mockup_note`.execute(db)
  await sql`alter table runs drop column mockup_request`.execute(db)

  await replaceCheck(db, 'helps', 'helps_mode_of_decision', modeOfDecision(false))
  await replaceCheck(
    db,
    'helps',
    'helps_decision_known',
    sql`decision in (${list(HELP_DECISIONS_BEFORE)})`,
  )
  await replaceCheck(db, 'phases', 'phases_name_known', sql`name in (${list(PHASE_NAMES_BEFORE)})`)
  await replaceCheck(db, 'runs', 'runs_phase_known', phaseCurrent(RUN_PHASES_BEFORE))
  await replaceCheck(db, 'runs', 'runs_kind_known', sql`kind in (${list(RUN_KINDS_BEFORE)})`)

  await sql`alter table mockup_rounds drop constraint mockup_rounds_base_fk`.execute(db)
  await sql`alter table mockups drop constraint mockups_picked_variant_fk`.execute(db)
  await db.schema.dropTable('mockup_variants').execute()
  await db.schema.dropTable('mockup_rounds').execute()
  await db.schema.dropTable('mockups').execute()
}
