import { foldsCase } from '@board/platform'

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

export type Judgement =
  { kind: 'allowed' } | { kind: 'respell'; planned: string } | { kind: 'none' }

/**
 * `isAllowed`, and on a platform that ignores case also an entry matched ignoring case: allowed
 * when every segment in which the path differs from the entry is already there in the path's case,
 * else the spelling to use instead. `held` takes a path's leading segments and gives the last one
 * as it is already there (in the path's case when that one is), or null when none is.
 */
export function judgeAllowed(
  path: string,
  allowed: readonly string[],
  platform: NodeJS.Platform,
  held: (prefix: string) => string | null,
): Judgement {
  if (allowed.includes(path)) return { kind: 'allowed' }
  const folds = foldsCase(platform)
  const fold = (text: string) => (folds ? text.toLowerCase() : text)
  const segments = path.split('/')
  const name = segments.at(-1) ?? ''
  const covered = !ENV_FILE.test(fold(name)) && fold(name) !== ENV_TEMPLATE
  let planned: string | null = null
  for (const entry of allowed) {
    const under = entry.endsWith('/')
    const named = (under ? entry.slice(0, -1) : entry).split('/')
    if (under ? !covered || segments.length <= named.length : segments.length !== named.length)
      continue
    if (!named.every((segment, i) => fold(segment) === fold(segments[i] ?? ''))) continue
    const differs = named.flatMap((segment, i) => (segment === segments[i] ? [] : [i]))
    if (differs.every((i) => held(segments.slice(0, i + 1).join('/')) === segments[i]))
      return { kind: 'allowed' }
    if (planned !== null) continue
    const spelled = [...segments]
    for (const i of differs)
      spelled[i] = held([...spelled.slice(0, i), segments[i]].join('/')) ?? named[i]!
    planned = spelled.join('/')
  }
  return planned === null ? { kind: 'none' } : { kind: 'respell', planned }
}
