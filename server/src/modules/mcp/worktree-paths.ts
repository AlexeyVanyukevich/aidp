import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/**
 * The entries among `paths` that name an existing directory in the worktree. An absolute entry or
 * one with a `..` segment is skipped, so nothing outside the worktree is read; a worktree that
 * cannot be read yields none, and the checks that need it are skipped.
 */
export function directoriesAmong(worktreePath: string | null, paths: string[]): Set<string> {
  const found = new Set<string>()
  if (worktreePath === null) return found
  for (const path of paths) {
    if (path.trim() === '' || isAbsolute(path) || path.split(/[\\/]/).includes('..')) continue
    try {
      if (statSync(join(worktreePath, path)).isDirectory()) found.add(path)
    } catch {
      // A path that is missing or unreadable is not a directory.
    }
  }
  return found
}
