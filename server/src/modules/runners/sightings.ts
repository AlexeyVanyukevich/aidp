import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'

/**
 * Records that a local board heard from a runner, and answers when it last had; null the first
 * time. One statement, because a starting runner sends several first requests at once and there
 * is no row yet for them to lock.
 */
export async function recordSighting(
  db: Kysely<Database>,
  runnerId: string,
  now: Date,
): Promise<Date | null> {
  const { rows } = await sql<{ previous: Date | null }>`
    with previous as (
      select last_seen_at from runner_sightings where runner_id = ${runnerId}
    )
    insert into runner_sightings (runner_id, last_seen_at) values (${runnerId}, ${now})
    on conflict (runner_id) do update set last_seen_at = excluded.last_seen_at
    returning (select last_seen_at from previous) as previous`.execute(db)
  return rows[0]?.previous ?? null
}
