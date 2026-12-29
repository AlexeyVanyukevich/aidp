import { Kysely, sql } from 'kysely'

// Board-wide settings the owner chooses in the app, one row; each project's command timeout; and
// whether a registered runner accepts an untested Claude Code.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`create table board_settings (
    id boolean primary key default true constraint board_settings_one_row check (id),
    resume_at_reset boolean not null default false,
    context_ceiling_tokens integer not null default 150000
      constraint board_settings_context_ceiling_positive check (context_ceiling_tokens > 0),
    board_project_key text default 'AIDP',
    claude_allow_untested boolean not null default false
  )`.execute(db)
  await sql`insert into board_settings (id) values (true)`.execute(db)
  await sql`alter table projects add column test_timeout_seconds integer not null default 1800
    constraint projects_test_timeout_seconds_range check (test_timeout_seconds between 1 and 86400)`.execute(
    db,
  )
  await sql`alter table runners add column allow_untested boolean not null default false`.execute(
    db,
  )
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`alter table runners drop column allow_untested`.execute(db)
  await sql`alter table projects drop column test_timeout_seconds`.execute(db)
  await sql`drop table board_settings`.execute(db)
}
