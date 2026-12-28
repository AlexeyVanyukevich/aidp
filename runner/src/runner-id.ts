import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** What the board's claim and heartbeat requests accept. */
const MAX_LENGTH = 100
/** The hyphen and eight hex characters that tell two machines of one hostname apart. */
const SUFFIX_LENGTH = 9

/**
 * The name this runner claims under: `RUNNER_ID` when set, else the one stored in
 * `<home>/runner-id`, else one made now and stored there. A home that already holds runs or
 * worktrees was claimed under the bare hostname, which it keeps, so those runs stay with it.
 * Call it once the home is known to be this board's, and before anything makes `runs`.
 */
export function resolveRunnerId(set: string | undefined, home: string, host: string): string {
  const named = set?.trim()
  if (named) return named
  const file = join(home, 'runner-id')
  const stored = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  if (stored !== '') return stored
  const worked = ['runs', 'worktrees'].some((folder) => existsSync(join(home, folder)))
  const id = worked
    ? host.slice(0, MAX_LENGTH)
    : `${host.slice(0, MAX_LENGTH - SUFFIX_LENGTH)}-${randomBytes(4).toString('hex')}`
  mkdirSync(home, { recursive: true })
  writeFileSync(file, id)
  return id
}
