import { Kysely, sql } from 'kysely'

// Whether the board keeps the project's clone under its home. Every existing project is false:
// its repo_path is a checkout the owner keeps.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`alter table projects add column repo_kept boolean not null default false`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse rather than delete: dropping the column would forget which clones the board keeps.
  const { rows } = await sql<{ n: string }>`select count(*)::text as n
    from projects where repo_kept`.execute(db)
  if (Number(rows[0]?.n ?? 0) > 0) {
    throw new Error('Cannot undo 022_repo_kept: a project keeps its clone with the board.')
  }
  await sql`alter table projects drop column repo_kept`.execute(db)
}
