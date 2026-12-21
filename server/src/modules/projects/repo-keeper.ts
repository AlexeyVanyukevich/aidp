import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { matchesGithubRepo } from './repo-inspector.js'

const run = promisify(execFile)

/** A clone that takes longer than this is given up, and its folder removed. */
export const CLONE_TIMEOUT_MS = 300_000
export const FETCH_TIMEOUT_MS = 120_000
const OUTPUT_TAIL = 2000

/** What the board's own git work can refuse, named for the page. */
export type KeeperFailure =
  | { reason: 'clone_failed'; output: string }
  | { reason: 'folder_in_use' }
  | { reason: 'base_missing'; output: string }
  | { reason: 'fetch_failed'; output: string }

export class KeeperError extends Error {
  constructor(readonly failure: KeeperFailure) {
    super(failure.reason)
  }
}

/**
 * The board's own clones: `<home>/repos/<KEY>`, made from `<cloneBase>/<github_repo>.git`, and the
 * throwaway worktree a kept project's commands are checked in. Injectable beside `RepoInspector`.
 */
export interface RepoKeeper {
  /** The folder a project's kept clone lives in. */
  folder(key: string): string
  /**
   * Makes the kept clone of `key`, or reuses the folder when it is a git repository whose origin
   * is `githubRepo`; returns its real path. Throws `KeeperError` (`clone_failed`, `folder_in_use`).
   */
  ensure(key: string, githubRepo: string): Promise<string>
  /**
   * Runs `check` in a throwaway detached worktree of a fresh `origin/<base>` of the clone at
   * `path`, removed afterwards. Throws `KeeperError` (`base_missing`, `fetch_failed`).
   */
  inBase<T>(path: string, base: string, check: (directory: string) => Promise<T>): Promise<T>
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL ? text.slice(text.length - OUTPUT_TAIL) : text
}

function outputOf(error: unknown): string {
  const e = error as { stderr?: string; stdout?: string; message?: string }
  return tail(`${e.stderr ?? ''}${e.stdout ?? ''}`.trim() || (e.message ?? String(error)))
}

/** Git as the server runs it: a time limit, no prompt for credentials, no console window. */
export const runGit = (cwd: string, args: string[], timeout = FETCH_TIMEOUT_MS) =>
  run('git', args, {
    cwd,
    timeout,
    windowsHide: true,
    // A listing of a large tree is longer than execFile's default.
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })

export function createRepoKeeper(options: { home: string; cloneBase: string }): RepoKeeper {
  const folder = (key: string) => join(options.home, 'repos', key)
  const urlOf = (githubRepo: string) => `${options.cloneBase}/${githubRepo}.git`
  const git = runGit

  const originOf = async (path: string): Promise<string | undefined> => {
    try {
      const { stdout } = await git(path, ['remote', 'get-url', 'origin'])
      return stdout.trim()
    } catch {
      return undefined
    }
  }

  const pointsAt = async (origin: string, githubRepo: string): Promise<boolean> => {
    if (matchesGithubRepo([origin], githubRepo)) return true
    const wanted = urlOf(githubRepo)
    if (origin === wanted) return true
    try {
      return (await realpath(origin)) === (await realpath(wanted))
    } catch {
      return false
    }
  }

  return {
    folder,
    async ensure(key, githubRepo) {
      const target = folder(key)
      if (existsSync(target)) {
        const origin = await originOf(target)
        if (origin === undefined || !(await pointsAt(origin, githubRepo))) {
          throw new KeeperError({ reason: 'folder_in_use' })
        }
        return realpath(target)
      }
      await mkdir(join(options.home, 'repos'), { recursive: true })
      try {
        await git(
          options.home,
          ['clone', '--no-checkout', '--', urlOf(githubRepo), target],
          CLONE_TIMEOUT_MS,
        )
      } catch (error) {
        await rm(target, { recursive: true, force: true })
        throw new KeeperError({ reason: 'clone_failed', output: outputOf(error) })
      }
      return realpath(target)
    },
    async inBase(path, base, check) {
      const scratch = await mkdtemp(join(tmpdir(), 'aidp-check-'))
      const directory = join(scratch, 'tree')
      // A private ref, so this fetch never takes the lock of the ref the runner fetches into.
      const ref = `refs/aidp/check/${randomBytes(6).toString('hex')}`
      try {
        try {
          await git(path, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:${ref}`])
        } catch (error) {
          const output = outputOf(error)
          throw new KeeperError({
            reason: /couldn't find remote ref/i.test(output) ? 'base_missing' : 'fetch_failed',
            output,
          })
        }
        try {
          await git(path, ['worktree', 'add', '--detach', directory, ref])
        } catch (error) {
          throw new KeeperError({ reason: 'fetch_failed', output: outputOf(error) })
        }
        return await check(directory)
      } finally {
        await git(path, ['worktree', 'remove', '--force', directory]).catch(() => undefined)
        await git(path, ['worktree', 'prune']).catch(() => undefined)
        await git(path, ['update-ref', '-d', ref]).catch(() => undefined)
        await rm(scratch, { recursive: true, force: true })
      }
    },
  }
}
