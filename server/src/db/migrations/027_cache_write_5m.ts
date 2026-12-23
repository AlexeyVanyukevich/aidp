import { Kysely, sql } from 'kysely'

// `prices.cache_write` stays the one-hour rate; `cache_write_5m` is the five-minute rate, which
// Anthropic publishes as 1.25 times the input price. Existing events wrote one-hour entries only,
// so their `cache_write_5m` stays 0.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('prices')
    .addColumn('cache_write_5m', 'numeric(12, 6)', (col) => col.notNull().defaultTo(0))
    .execute()
  await sql`update prices set cache_write_5m = input * 1.25`.execute(db)
  await db.schema
    .alterTable('prices')
    .addCheckConstraint('prices_cache_write_5m_not_negative', sql`cache_write_5m >= 0`)
    .execute()
  await db.schema
    .alterTable('events')
    .addColumn('cache_write_5m', 'bigint', (col) => col.notNull().defaultTo(0))
    .execute()
  await db.schema
    .alterTable('events')
    .addCheckConstraint(
      'events_cache_write_5m_within_cache_write',
      sql`cache_write_5m >= 0 and cache_write_5m <= cache_write`,
    )
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('events')
    .dropConstraint('events_cache_write_5m_within_cache_write')
    .execute()
  await db.schema.alterTable('events').dropColumn('cache_write_5m').execute()
  await db.schema
    .alterTable('prices')
    .dropConstraint('prices_cache_write_5m_not_negative')
    .execute()
  await db.schema.alterTable('prices').dropColumn('cache_write_5m').execute()
}
