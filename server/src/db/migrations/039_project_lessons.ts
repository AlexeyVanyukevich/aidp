import { Kysely, sql } from 'kysely'

// The standing lessons the owner keeps for a project's specs. `seq` keeps the order they were
// added in, so an edit leaves a lesson in its place; a project's lessons go with its row.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`create table project_lessons (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references projects (id) on delete cascade,
    seq bigint generated always as identity,
    text text not null
      constraint project_lessons_text_length check (char_length(text) between 1 and 500)
  )`.execute(db)
  await sql`create index project_lessons_order on project_lessons (project_id, seq)`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`drop table project_lessons`.execute(db)
}
