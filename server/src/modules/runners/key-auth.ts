import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { UnauthorizedError } from '../../shared/errors.js'
import { bearer, hashToken } from '../../shared/tokens.js'
import { CONNECTED_MS, publishRunnerChange } from './waiting.js'

/** The registered runner a key names. */
export interface RunnerIdentity {
  id: string
  ownerId: string
  allProjects: boolean
}

/** What a hosted board's refusal of a runner key says, so a runner can tell it from any other. */
export const REFUSED_KEY_DETAILS = { runner_keys: 'registered' }

/**
 * A hosted board's check of a runner key: a registered runner that is not removed, seen at `now`.
 * The shared key, a removed one and an unknown one are refused alike. A runner that connects,
 * rather than one already connected, is told to the cards.
 */
export async function authenticateRunner(
  db: Kysely<Database>,
  header: string | undefined,
  now: Date,
): Promise<RunnerIdentity> {
  const token = bearer(header)
  const [row] =
    token === undefined
      ? []
      : (
          await sql<{
            id: string
            owner_id: string
            all_projects: boolean
            previous: Date | null
          }>`with seen as (
              select id, last_seen_at from runners
              where key_hash = ${hashToken(token)} and removed_at is null
              for no key update
            )
            update runners set last_seen_at = ${now} from seen where runners.id = seen.id
            returning runners.id, runners.owner_id, runners.all_projects,
              seen.last_seen_at as previous`.execute(db)
        ).rows
  if (row === undefined) throw new UnauthorizedError(REFUSED_KEY_DETAILS)
  if (row.previous === null || now.getTime() - row.previous.getTime() > CONNECTED_MS)
    await publishRunnerChange(db, row.owner_id, now)
  return { id: row.id, ownerId: row.owner_id, allProjects: row.all_projects }
}
