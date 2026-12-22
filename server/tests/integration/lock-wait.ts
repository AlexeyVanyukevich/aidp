import { sql, type Kysely } from 'kysely'
import type { Database } from '../../src/db/schema.js'

/** The limit on every wait of a lock test, under the 30 s test timeout. */
export const STAGE_MS = 8_000
/** How often `untilBlocked` looks at `pg_stat_activity`. */
export const POLL_MS = 25

/** The promise's value, or a rejection naming the stage and the limit once `ms` has passed. */
export function within<T>(promise: Promise<T>, ms: number, stage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${stage} did not finish within ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Resolves when `locked` does; rejects with the holder's own error if the holder fails first. */
export function untilLocked(
  locked: Promise<void>,
  holder: Promise<unknown>,
  ms: number,
): Promise<void> {
  const holderFailed = holder.then(() => new Promise<never>(() => undefined))
  return within(Promise.race([locked, holderFailed]), ms, "the holder's lock")
}

/** Resolves once another backend of this database waits on a lock. */
export async function untilBlocked(db: Kysely<Database>, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    const found = await sql<{ pid: number }>`select pid from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
      and wait_event_type = 'Lock'`.execute(db)
    if (found.rows.length > 0) return
    if (Date.now() >= deadline) throw new Error(`no backend was blocked on a lock within ${ms} ms`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}
