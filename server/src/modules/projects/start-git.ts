import { randomBytes } from 'node:crypto'
import { runGit } from './repo-keeper.js'

/** What a clone the owner keeps holds that origin does not. */
export interface Unpushed {
  branches: string[]
  paths: string[]
  more: boolean
}

/** What the repository of a project says about starting it. */
export type OriginState =
  | { state: 'unknown' }
  | { state: 'no_base'; branches: string[] }
  | { state: 'has_code' }
  | { state: 'unpushed_code'; unpushed: Unpushed }
  | { state: 'offered' }

/** The git reads behind Start the project. Injectable, as the other git work of the server is. */
export interface StartReads {
  /** `ownClone`: the folder is one the owner keeps, so it is also searched for unpushed code. */
  read(path: string, base: string, ownClone: boolean): Promise<OriginState>
}

/** Root files that do not make a tree hold code. */
const NOT_CODE = /^(\.gitignore|(readme|license)(\.[^/]*)?)$/i
const holdsCode = (paths: string[]) => paths.some((path) => !NOT_CODE.test(path))

/** At most this many branches and this many paths are named. */
const NAMED = 5

const lines = (text: string) => text.split('\n').filter((line) => line !== '')
const nulls = (text: string) => text.split('\0').filter((entry) => entry !== '')

export function createStartReads(): StartReads {
  // No optional lock: a read of the owner's clone never rewrites its index.
  const git = async (path: string, ...args: string[]) =>
    (await runGit(path, ['--no-optional-locks', ...args])).stdout

  const filesOf = async (path: string, commit: string) =>
    nulls(await git(path, 'ls-tree', '-r', '--name-only', '-z', commit))

  /**
   * Fetches into private refs alone. The empty `--refmap` keeps git from also updating
   * `origin/*` by the clone's configured refspec, whose locks the runner takes.
   */
  const fetch = (path: string, refspec: string) =>
    git(
      path,
      'fetch',
      '--refmap=',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-prune',
      '--no-recurse-submodules',
      'origin',
      refspec,
    )

  async function originBranches(path: string): Promise<string[]> {
    return lines(await git(path, 'ls-remote', '--heads', 'origin'))
      .map((line) => line.split('\t')[1] ?? '')
      .map((ref) => ref.replace(/^refs\/heads\//, ''))
      .sort()
  }

  /** The local branches and detached HEAD holding code on no branch of origin. */
  async function unpushedBranches(path: string, origin: string): Promise<string[]> {
    const heads = lines(
      await git(path, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    )
      .map((line) => line.split(' '))
      .map(([ref = '', commit = '']) => ({ name: ref.replace(/^refs\/heads\//, ''), commit }))
      .filter((head) => !head.name.startsWith('board/'))
    const detached = await git(path, 'symbolic-ref', '-q', 'HEAD').then(
      () => false,
      () => true,
    )
    if (detached) {
      const commit = (await git(path, 'rev-parse', 'HEAD')).trim()
      heads.push({ name: 'HEAD', commit })
    }
    const fetched = lines(await git(path, 'for-each-ref', '--format=%(refname)', origin))
    const found: string[] = []
    for (const head of heads) {
      const ahead = await git(path, 'rev-list', '--max-count=1', head.commit, '--not', ...fetched)
      if (ahead.trim() !== '' && holdsCode(await filesOf(path, head.commit))) found.push(head.name)
    }
    return found.sort()
  }

  /** Files holding code that were never committed: untracked, or staged or changed. */
  async function uncommittedPaths(path: string): Promise<string[]> {
    const status = await git(
      path,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--no-renames',
    )
    return (
      nulls(status)
        // A deletion alone leaves nothing to lose.
        .filter((entry) => !/^[ D]{2}$/.test(entry.slice(0, 2)))
        .map((entry) => entry.slice(3))
        .filter((file) => holdsCode([file]))
        .sort()
    )
  }

  return {
    async read(path, base, ownClone) {
      const scratch = `refs/aidp/start/${randomBytes(6).toString('hex')}`
      try {
        const branches = await originBranches(path)
        if (branches.length > 0 && !branches.includes(base)) return { state: 'no_base', branches }
        if (branches.length > 0) {
          await fetch(path, `+refs/heads/${base}:${scratch}/base`)
          if (holdsCode(await filesOf(path, `${scratch}/base`))) return { state: 'has_code' }
        }
        if (!ownClone) return { state: 'offered' }
        if (branches.length > 0) await fetch(path, `+refs/heads/*:${scratch}/origin/*`)
        const unpushed = await unpushedBranches(path, `${scratch}/origin`)
        const paths = await uncommittedPaths(path)
        if (unpushed.length === 0 && paths.length === 0) return { state: 'offered' }
        return {
          state: 'unpushed_code',
          unpushed: {
            branches: unpushed.slice(0, NAMED),
            paths: paths.slice(0, NAMED),
            more: unpushed.length > NAMED || paths.length > NAMED,
          },
        }
      } catch {
        return { state: 'unknown' }
      } finally {
        const made = await git(path, 'for-each-ref', '--format=%(refname)', scratch).catch(() => '')
        for (const ref of lines(made))
          await git(path, 'update-ref', '-d', ref).catch(() => undefined)
      }
    },
  }
}
