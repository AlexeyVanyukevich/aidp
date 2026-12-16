import { Kysely, sql } from 'kysely'

// The platforms a task or a proposal is specific to. Every existing row gets the empty set, which
// is a task that concerns every platform.
export async function up(db: Kysely<any>): Promise<void> {
  for (const table of ['tasks', 'proposals']) {
    await sql`alter table ${sql.table(table)}
      add column platforms text[] not null default '{}'`.execute(db)
    await sql`alter table ${sql.table(table)}
      add constraint ${sql.id(`${table}_platforms_known`)}
      check (platforms <@ array['windows', 'macos', 'ubuntu'])`.execute(db)
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse rather than delete: dropping the column would unmark what the owner marked.
  for (const table of ['tasks', 'proposals']) {
    const { rows } = await sql<{ n: string }>`select count(*)::text as n
      from ${sql.table(table)} where cardinality(platforms) > 0`.execute(db)
    if (Number(rows[0]?.n ?? 0) > 0) {
      throw new Error(`Cannot roll back 020: ${table} with platforms exist, and would lose them.`)
    }
  }
  for (const table of ['tasks', 'proposals']) {
    await sql`alter table ${sql.table(table)} drop column platforms`.execute(db)
  }
}
