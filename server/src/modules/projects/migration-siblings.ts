import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { MigrationSiblings } from '../approvals/approval-rules.js'
import { runGit } from './repo-keeper.js'

/** Runs `git` with these arguments in `cwd` and returns its output; rejects when git fails. */
export type GitRun = (cwd: string, args: string[], timeout?: number) => Promise<string>

const defaultGit: GitRun = async (cwd, args, timeout) => (await runGit(cwd, args, timeout)).stdout

/**
 * What a migration request is checked against: whether `path` exists in the run's worktree, and
 * the file names directly beside it, in the worktree and on `ref`, which is `origin/<base>` as
 * last fetched unless the caller names another. Either source that cannot be read is left out;
 * nothing is fetched here. With no worktree to read, a name listed on the ref is a file that
 * exists.
 */
export async function readMigrationSiblings(
  where: { worktreePath: string | null; repoPath: string; baseBranch: string; ref?: string },
  path: string,
  git: GitRun = defaultGit,
): Promise<MigrationSiblings> {
  const directory = dirname(path)
  const names = new Set<string>()
  let exists = false
  if (where.worktreePath !== null && !isAbsolute(path)) {
    exists = existsSync(join(where.worktreePath, path))
    try {
      for (const entry of await readdir(join(where.worktreePath, directory)))
        if ((await stat(join(where.worktreePath, directory, entry))).isFile()) names.add(entry)
    } catch {
      // The directory is not in the worktree.
    }
  }
  try {
    const out = await git(where.repoPath, [
      'ls-tree',
      `${where.ref ?? `origin/${where.baseBranch}`}:${directory}`,
    ])
    for (const line of out.split('\n')) {
      const match = /^\d+ blob \S+\t(.+)$/.exec(line)
      if (match?.[1] !== undefined) names.add(match[1])
    }
  } catch {
    // `origin/<base>` does not resolve in the repository, or has no such directory.
  }
  if (where.worktreePath === null) exists = names.has(basename(path))
  return { exists, siblings: [...names] }
}

/** How long a hosted board waits for the fetch before a migration request is checked. */
export const MIGRATION_FETCH_TIMEOUT_MS = 20_000

/**
 * Fetches the base branch into the server's clone, into a ref of its own, and answers the ref a
 * migration request is checked against: that one after a successful fetch, this time or before,
 * and `origin/<base>` when there has been none. A failed fetch is logged and refuses nothing.
 * The empty `--refmap` keeps git from also writing `origin/<base>`.
 */
export async function fetchMigrationBase(
  where: { repoPath: string; baseBranch: string },
  log: { warn(obj: object, msg: string): void },
  git: GitRun = defaultGit,
): Promise<string> {
  const ref = `refs/aidp/migration-base/${where.baseBranch}`
  try {
    await git(
      where.repoPath,
      [
        'fetch',
        '--refmap=',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-prune',
        '--no-recurse-submodules',
        'origin',
        `+refs/heads/${where.baseBranch}:${ref}`,
      ],
      MIGRATION_FETCH_TIMEOUT_MS,
    )
    return ref
  } catch (error) {
    log.warn({ err: error }, 'the base branch was not fetched: a migration is checked as before')
  }
  try {
    await git(where.repoPath, ['rev-parse', '--verify', '--quiet', ref])
    return ref
  } catch {
    return `origin/${where.baseBranch}`
  }
}
