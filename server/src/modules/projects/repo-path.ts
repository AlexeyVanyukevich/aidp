import { realpathSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/** What a repository path is judged by: the OS's rules and its disk, injected for tests. */
export interface PathRules {
  platform: NodeJS.Platform
  /** The real path as the OS gives it: long names, the disk's case, symlinks resolved. */
  realpath: (path: string) => string
  stat: (path: string) => 'file' | 'directory' | null
}

/** The machine's own: Node's native realpath, since the JavaScript one keeps 8.3 names and case. */
export const realPathRules: PathRules = {
  platform: process.platform,
  realpath: (path) => realpathSync.native(path),
  stat: (path) => {
    try {
      return statSync(path).isDirectory() ? 'directory' : 'file'
    } catch {
      return null
    }
  },
}

const pathOf = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix)

/** Absolute by the rules of the OS: a drive or UNC path on Windows, a path from `/` elsewhere. */
function absolute(raw: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /^([a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(raw) : raw.startsWith('/')
}

/** A path with no trailing separator, unless it is a root. */
function trimmed(path: string, platform: NodeJS.Platform): string {
  const p = pathOf(platform)
  const normal = p.normalize(path)
  return normal.length > p.parse(normal).root.length ? normal.replace(/[\\/]+$/, '') : normal
}

/**
 * A repository path as the server stores it. A path not absolute on this OS is refused. One that
 * names a folder becomes the folder's real path; one that does not keeps its normalized text,
 * marked `directory: false`, so it can still be matched against the paths already stored.
 */
export function normalizeRepoPath(
  raw: string,
  rules: PathRules,
): { reason: 'not_absolute' } | { path: string; directory: boolean } {
  if (!absolute(raw, rules.platform)) return { reason: 'not_absolute' }
  const normal = trimmed(raw, rules.platform)
  if (rules.stat(normal) !== 'directory') return { path: normal, directory: false }
  try {
    return { path: trimmed(rules.realpath(normal), rules.platform), directory: true }
  } catch {
    return { path: normal, directory: false }
  }
}

/** Whether two stored forms name one folder: case is ignored on Windows and macOS. */
export function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const fold = (p: string) => {
    const t = trimmed(p, platform)
    return platform === 'win32' || platform === 'darwin' ? t.toLowerCase() : t
  }
  return fold(a) === fold(b)
}

/**
 * A stored path's form for comparison: its real path where it still names a folder on this
 * machine, and its text otherwise (a project stored before paths were made canonical, or one
 * whose clone has gone).
 */
export function storedForm(stored: string, rules: PathRules): string {
  const result = normalizeRepoPath(stored, rules)
  return 'reason' in result ? stored : result.path
}
