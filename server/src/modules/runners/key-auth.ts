import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { UnauthorizedError } from '../../shared/errors.js'
import { bearer, hashToken } from '../../shared/tokens.js'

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
 * The shared key, a removed one and an unknown one are refused alike.
 */
export async function authenticateRunner(
  db: Kysely<Database>,
  header: string | undefined,
  now: Date,
): Promise<RunnerIdentity> {
  const token = bearer(header)
  const row =
    token === undefined
      ? undefined
      : await db
          .updateTable('runners')
          .set({ last_seen_at: now })
          .where('key_hash', '=', hashToken(token))
          .where('removed_at', 'is', null)
          .returning(['id', 'owner_id', 'all_projects'])
          .executeTakeFirst()
  if (row === undefined) throw new UnauthorizedError(REFUSED_KEY_DETAILS)
  return { id: row.id, ownerId: row.owner_id, allProjects: row.all_projects }
}
