import { Kysely, sql } from 'kysely'

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '))

// Repeated here rather than imported, as in 001: a migration records what was applied.
const RUN_KINDS_BEFORE = ['spec', 'delivery', 'title', 'rephrase', 'help']
const RUN_KINDS = [...RUN_KINDS_BEFORE, 'ideas']
const RUN_PHASES_BEFORE = ['spec', 'plan', 'build', 'verify', 'title', 'rephrase']
const RUN_PHASES = [...RUN_PHASES_BEFORE, 'ideas']
const PHASE_NAMES_BEFORE = ['spec', 'plan', 'build', 'verify', 'title', 'help', 'rephrase']
const PHASE_NAMES = [...PHASE_NAMES_BEFORE, 'ideas']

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

// An ideas request belongs to a project, not a task: a run has a task or a project, never both.
// Its proposals are ideas with no task; they are never related, so they carry no approval.
export async function up(db: Kysely<any>): Promise<void> {
  await replaceCheck(db, 'runs', 'runs_kind_known', sql`kind in (${list(RUN_KINDS)})`)
  await replaceCheck(db, 'runs', 'runs_phase_known', phaseCurrent(RUN_PHASES))
  await replaceCheck(db, 'phases', 'phases_name_known', sql`name in (${list(PHASE_NAMES)})`)

  await sql`alter table runs alter column task_id drop not null`.execute(db)
  await sql`alter table runs add column project_id uuid references projects(id)`.execute(db)
  await sql`alter table runs add column ideas_note text`.execute(db)
  await sql`alter table runs add constraint runs_task_xor_project
    check ((task_id is null) <> (project_id is null))`.execute(db)
  await sql`alter table runs add constraint runs_project_kinds
    check ((project_id is null or kind in ('ideas', 'help'))
      and (kind <> 'ideas' or project_id is not null))`.execute(db)
  await sql`alter table runs add constraint runs_ideas_note_only_ideas
    check (ideas_note is null
      or (kind = 'ideas' and char_length(btrim(ideas_note)) between 1 and 1000))`.execute(db)
  await sql`create unique index runs_ideas_in_flight on runs (project_id)
    where kind = 'ideas' and status in ('queued', 'running')`.execute(db)
  await sql`create index runs_by_project on runs (project_id) where project_id is not null`.execute(
    db,
  )

  await sql`alter table proposals alter column task_id drop not null`.execute(db)
  await sql`alter table proposals alter column phase_id drop not null`.execute(db)
  await sql`alter table proposals add constraint proposals_taskless_unrelated
    check (task_id is not null
      or (not related and approval_id is null and workaround_md is null))`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse rather than delete: an ideas run, a project-level help and an idea carry events, cost
  // and the owner's pending decisions that would be lost.
  const { rows } = await sql<{ n: string }>`select (
      (select count(*) from runs where task_id is null)
      + (select count(*) from proposals where task_id is null))::text as n`.execute(db)
  if (Number(rows[0]?.n ?? 0) > 0) {
    throw new Error(
      'Cannot roll back 023: ideas runs, project-level helps or ideas exist, and would be lost.',
    )
  }
  await sql`alter table proposals drop constraint proposals_taskless_unrelated`.execute(db)
  await sql`alter table proposals alter column phase_id set not null`.execute(db)
  await sql`alter table proposals alter column task_id set not null`.execute(db)

  await sql`drop index runs_by_project`.execute(db)
  await sql`drop index runs_ideas_in_flight`.execute(db)
  await sql`alter table runs drop constraint runs_ideas_note_only_ideas`.execute(db)
  await sql`alter table runs drop constraint runs_project_kinds`.execute(db)
  await sql`alter table runs drop constraint runs_task_xor_project`.execute(db)
  await sql`alter table runs drop column ideas_note`.execute(db)
  await sql`alter table runs drop column project_id`.execute(db)
  await sql`alter table runs alter column task_id set not null`.execute(db)

  await replaceCheck(db, 'phases', 'phases_name_known', sql`name in (${list(PHASE_NAMES_BEFORE)})`)
  await replaceCheck(db, 'runs', 'runs_phase_known', phaseCurrent(RUN_PHASES_BEFORE))
  await replaceCheck(db, 'runs', 'runs_kind_known', sql`kind in (${list(RUN_KINDS_BEFORE)})`)
}
