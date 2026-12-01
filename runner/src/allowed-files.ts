/** A secrets file name, which the guard refuses to write and no `/` entry ever covers. */
export const ENV_FILE = /^\.env(\..*)?$/

/**
 * Whether a worktree-relative path is allowed by the list: it equals an entry, or an entry ends
 * with `/` and the path starts with it. A `/` entry never covers a secrets file.
 */
export function isAllowed(path: string, allowed: readonly string[]): boolean {
  if (allowed.includes(path)) return true
  if (ENV_FILE.test(path.split('/').at(-1) ?? '')) return false
  return allowed.some((entry) => entry.endsWith('/') && path.startsWith(entry))
}
