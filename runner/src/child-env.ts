import { delimiter } from 'node:path'

const REMOVED = new Set(['RUNNER_KEY', 'DATABASE_URL', 'PORT', 'INIT_CWD'])

/**
 * The entries `npm run` put in front of PATH: the leading consecutive `…/node_modules/.bin`
 * entries, then one `…/node-gyp-bin` entry right after them. Without a leading `.bin` entry
 * nothing is removed.
 */
function withoutNpmPath(path: string): string {
  const entries = path.split(delimiter)
  let end = 0
  while (end < entries.length && entries[end]!.endsWith('/node_modules/.bin')) end++
  if (end === 0) return path
  if (end < entries.length && entries[end]!.endsWith('/node-gyp-bin')) end++
  return entries.slice(end).join(delimiter)
}

/**
 * The environment a child of the runner inherits: the runner's own, without the variables that
 * belong to the board (its key, its database, its port and every `BOARD_*`) and without what
 * `npm run` added (lowercase `npm_*`, `INIT_CWD`, and its PATH entries when `npm_lifecycle_event`
 * is set).
 */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (REMOVED.has(key) || key.startsWith('BOARD_') || key.startsWith('npm_')) continue
    result[key] = value
  }
  if (env.npm_lifecycle_event !== undefined && result.PATH !== undefined) {
    result.PATH = withoutNpmPath(result.PATH)
  }
  return result
}
