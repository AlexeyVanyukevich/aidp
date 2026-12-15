/**
 * The one check of a path the owner allows at a block, shared by the Allow files route and, without
 * the worktree, by the check of a `recommend` result. Pure: it reads nothing; the route hands it
 * the worktree's directories through `isDirectory`.
 */

export type AllowPathReason =
  | 'blank'
  | 'worktree_root'
  | 'absolute'
  | 'outside'
  | 'directory_without_slash'
  | 'env_file'
  | 'migration'

/** A secrets file name, as the runner's `ENV_FILE` decides. */
const ENV_FILE = /^\.env(?!\.example$)(\..*)?$/

/** A path with a `migrations` segment whose file name does not start with `index.`. */
const isMigration = (path: string): boolean => {
  const segments = path.split('/')
  return segments.includes('migrations') && !(segments.at(-1) ?? '').startsWith('index.')
}

/** The reason a path may not be allowed, null when it may. The first rule that matches wins. */
export function allowPathReason(
  path: string,
  isDirectory?: (path: string) => boolean,
): AllowPathReason | null {
  const trimmed = path.trim()
  if (trimmed === '') return 'blank'
  if (['/', './', '.'].includes(trimmed)) return 'worktree_root'
  if (trimmed.startsWith('/')) return 'absolute'
  const segments = trimmed.split('/')
  if (segments.includes('..')) return 'outside'
  if (!trimmed.endsWith('/') && isDirectory?.(trimmed) === true) return 'directory_without_slash'
  if (ENV_FILE.test(segments.at(-1) ?? '')) return 'env_file'
  if (isMigration(trimmed)) return 'migration'
  return null
}
