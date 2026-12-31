import { dirname, posix, win32 } from 'node:path'
import { CLI_PATH } from './self.js'

const REMOVED = new Set(['RUNNER_KEY', 'SECRETS_KEY', 'DATABASE_URL', 'PORT', 'INIT_CWD'])

/** The board's own checkout: `runner/bin/<cli>` is two levels below it. */
export const BOARD_CHECKOUT = dirname(dirname(dirname(CLI_PATH)))

/**
 * What every setup command, test command and agent session of a run is given over anything
 * inherited: a project's script installs no Claude Code plugins for a worktree that will go.
 */
export const RUN_ENV: Readonly<Record<string, string>> = { CHARTER_SKIP_PLUGINS: '1' }

/**
 * Whether `entry` lies in `root` or below it, by the platform's own rules for paths. A relative
 * entry is relative to the child's own directory, not the runner's, and is kept.
 */
function inside(entry: string, root: string, platform: NodeJS.Platform): boolean {
  const path = platform === 'win32' ? win32 : posix
  if (!path.isAbsolute(entry)) return false
  const fold = (p: string) => {
    const resolved = path.resolve(p).replace(/[\\/]+$/, '')
    return platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const a = fold(entry)
  const b = fold(root)
  return a === b || a.startsWith(`${b}${path.sep}`)
}

/**
 * The entries `npm run` put in front of PATH: the leading consecutive `…/node_modules/.bin`
 * entries, the parents' of the checkout included, then one `…/node-gyp-bin` entry right after
 * them, with either separator. Without a leading `.bin` entry nothing is removed.
 */
function withoutNpmPath(entries: string[]): string[] {
  const bin = (entry: string) => /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(entry)
  let end = 0
  while (end < entries.length && bin(entries[end]!)) end++
  if (end === 0) return entries
  if (end < entries.length && /[\\/]node-gyp-bin[\\/]?$/.test(entries[end]!)) end++
  return entries.slice(end)
}

/** What would open a prompt, such as the one an editor's terminal sets. */
const PROMPTING = new Set(['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE'])

/**
 * `env` for a git command that must never wait for a person: no askpass program, and git and its
 * credential manager told not to prompt. Names are compared as Windows does, ignoring case.
 */
export function unattendedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env }
  for (const name of Object.keys(result)) if (PROMPTING.has(name.toUpperCase())) delete result[name]
  result.GIT_TERMINAL_PROMPT = '0'
  result.GCM_INTERACTIVE = 'never'
  return result
}

/**
 * The environment a child of the runner inherits: the runner's own, without the variables that
 * belong to the board (its keys, its database, its port and every `BOARD_*`), without what
 * `npm run` added (lowercase `npm_*`, `INIT_CWD`, and, when `npm_lifecycle_event` is set, its
 * leading PATH entries), and without any `PATH` entry inside the board's own checkout: a
 * project's command finds its own tools, not the board's. An uppercase `NPM_*` is the owner's
 * and stays. On Windows, git is also given `core.longpaths`, after any `GIT_CONFIG_*` entries
 * the owner set, so the worktrees under the board's home can hold paths past 260 characters.
 */
export function childEnv(
  env: NodeJS.ProcessEnv,
  options: { checkout?: string; platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
  const checkout = options.checkout ?? BOARD_CHECKOUT
  const platform = options.platform ?? process.platform
  const delimiter = platform === 'win32' ? ';' : ':'
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (REMOVED.has(key) || key.startsWith('BOARD_') || key.startsWith('npm_')) continue
    if (key.toUpperCase() === 'PATH' && value !== undefined) {
      const entries = value.split(delimiter)
      const kept = env.npm_lifecycle_event === undefined ? entries : withoutNpmPath(entries)
      result[key] = kept
        .filter((entry) => entry === '' || !inside(entry, checkout, platform))
        .join(delimiter)
      continue
    }
    result[key] = value
  }
  if (platform === 'win32') {
    const count = Number(result.GIT_CONFIG_COUNT)
    const n = Number.isInteger(count) && count > 0 ? count : 0
    result[`GIT_CONFIG_KEY_${n}`] = 'core.longpaths'
    result[`GIT_CONFIG_VALUE_${n}`] = 'true'
    result.GIT_CONFIG_COUNT = String(n + 1)
  }
  return result
}
