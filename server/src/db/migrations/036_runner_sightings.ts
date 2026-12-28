import { Kysely, sql } from 'kysely'

// When a local board last heard from a runner, by the name the runner gives itself. A hosted
// board keeps the same on the runner's registration instead.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`create table runner_sightings (
    runner_id text primary key,
    last_seen_at timestamptz not null
  )`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`drop table runner_sightings`.execute(db)
}
