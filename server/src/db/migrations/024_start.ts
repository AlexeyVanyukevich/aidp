import { Kysely, sql } from 'kysely'

// What starting a project from nothing records on its task: that it is a Start task, the
// project's commands as they were when it was started, and what became of writing the new ones.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`alter table tasks add column start boolean not null default false`.execute(db)
  await sql`alter table tasks add column start_settings jsonb`.execute(db)
  await sql`alter table tasks add column start_result jsonb`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`alter table tasks drop column start_result`.execute(db)
  await sql`alter table tasks drop column start_settings`.execute(db)
  await sql`alter table tasks drop column start`.execute(db)
}
