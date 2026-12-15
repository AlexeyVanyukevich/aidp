/** A secrets file name, which the guard refuses to write and no `/` entry ever covers. */
export const ENV_FILE = /^\.env(?!\.example$)(\..*)?$/

/** The one `.env*` name that is no secrets file: a template, listed only by an exact entry. */
const ENV_TEMPLATE = '.env.example'

/**
 * Whether a worktree-relative path is allowed by the list: it equals an entry, or an entry ends
 * with `/` and the path starts with it. A `/` entry never covers a secrets file or the template.
 */
export function isAllowed(path: string, allowed: readonly string[]): boolean {
  if (allowed.includes(path)) return true
  const name = path.split('/').at(-1) ?? ''
  if (ENV_FILE.test(name) || name === ENV_TEMPLATE) return false
  return allowed.some((entry) => entry.endsWith('/') && path.startsWith(entry))
}
