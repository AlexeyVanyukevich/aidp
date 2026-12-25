import { Kysely, sql } from 'kysely'

// How many of a project's spec and delivery runs go at once, what their containers are given, and
// whether each run is isolated. A run never claimed has no mode yet; a claimed one was not isolated.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`alter table projects add column run_limit integer not null default 1
    constraint projects_run_limit_range check (run_limit between 1 and 10)`.execute(db)
  await sql`alter table projects add column run_image text`.execute(db)
  await sql`alter table projects add column container_env text[] not null default '{}'`.execute(db)
  await sql`alter table runs add column isolated boolean`.execute(db)
  await sql`update runs set isolated = false where started_at is not null`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`alter table runs drop column isolated`.execute(db)
  await sql`alter table projects drop column container_env`.execute(db)
  await sql`alter table projects drop column run_image`.execute(db)
  await sql`alter table projects drop column run_limit`.execute(db)
}
