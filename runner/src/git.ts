import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { absolutePath, canonicalPath, foldsCase, type PathDisk } from '@board/platform'
import type { Exec } from './exec.js'
import { createGithubApi, type GithubApiOptions } from './github-api.js'
import { githubRemote, NO_PROMPT, signInExplanation, type GithubRemote } from './git-remote.js'
import {
  gitAccountLookup,
  gitCredentialLookup,
  githubSource,
  type CredentialLookup,
} from './git-token.js'

export class GitError extends Error {
  constructor(
    readonly command: string,
    readonly output: string,
  ) {
    super(`${command} failed: ${output}`)
  }
}

/**
 * The only `gh` commands the board runs: it reads and opens pull requests, rewrites the body of
 * the one a continuing run works on, and posts nowhere.
 */
const GH_COMMANDS: readonly string[] = ['pr view', 'pr list', 'pr create', 'pr edit']

const VERIFY_DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '--find-renames']

/** How pull requests are reached without `gh`; the real machine's unless a test injects it. */
export interface GithubAccess extends GithubApiOptions {
  /** Where `BOARD_GITHUB_TOKEN` is read. */
  env?: NodeJS.ProcessEnv
  credential?: CredentialLookup
  /** Whether git holds an account under a repository's owner, for push and fetch. */
  account?: CredentialLookup
}

export class Git {
  /**
   * The last step queued on each repository. The daemon's two lanes share one `Git`, and a
   * repository's remote refs and worktree list take one change at a time: two fetches of one
   * base collide on its ref lock.
   */
  protected queues = new Map<string, Promise<unknown>>()

  constructor(
    protected readonly exec: Exec,
    /** The GitHub CLI, the fallback when there is no token, or null on a runner without one. */
    private readonly ghBin: string | null,
    /** The disk repository paths are judged on; this machine's unless a test injects one. */
    private readonly disk: PathDisk = {
      platform: process.platform,
      realpath: (path) => realpathSync.native(path),
    },
    /** Where a clone comes from: `<base>/<github_repo>.git` (`GIT_CLONE_BASE`). */
    protected readonly cloneBase: string = (
      process.env.GIT_CLONE_BASE?.trim() || 'https://github.com'
    ).replace(/\/+$/, ''),
    access: GithubAccess = {},
  ) {
    this.access = access
    this.env = access.env ?? process.env
    this.credential = access.credential ?? gitCredentialLookup({ env: this.env })
    this.account = access.account ?? gitAccountLookup({ env: this.env })
    this.github = createGithubApi(access)
  }

  private readonly access: GithubAccess
  private readonly env: NodeJS.ProcessEnv
  private readonly credential: CredentialLookup
  private readonly account: CredentialLookup
  private readonly github: ReturnType<typeof createGithubApi>

  /** What a second `Git`, sharing this one's repository queues, is made from. */
  parts() {
    return {
      exec: this.exec,
      ghBin: this.ghBin,
      disk: this.disk,
      cloneBase: this.cloneBase,
      access: this.access,
      queues: this.queues,
    }
  }

  /**
   * One key for every spelling of a repository: Git Bash's read first, made absolute, then its
   * canonical path (its text when it has none), in one case where the platform ignores case.
   */
  private queueKey(repo: string): string {
    const absolute = absolutePath(repo, process.cwd(), this.disk.platform)
    const canonical = canonicalPath(absolute, this.disk) ?? absolute
    return foldsCase(this.disk.platform) ? canonical.toLowerCase() : canonical
  }

  /**
   * For a project whose clone the board keeps, makes the clone when `repo` is not a git repository:
   * `git clone --no-checkout <base>/<github_repo>.git <repo>`, one step queued on the repository.
   * Nothing for a repository that exists or a project that is not kept; never removes a folder.
   */
  ensureClone(project: {
    repo_path: string
    repo_kept?: boolean | undefined
    github_repo?: string | undefined
  }): Promise<void> {
    if (project.repo_kept !== true || project.github_repo === undefined) return Promise.resolve()
    const { repo_path: repo, github_repo: name } = project
    return this.exclusive(repo, async () => {
      const there = await this.exec('git', ['-C', repo, 'rev-parse', '--git-dir'], {})
      if (there.code === 0) return
      mkdirSync(dirname(repo), { recursive: true })
      const url = `${this.cloneBase}/${name}.git`
      const result = await this.reach(['clone', '--no-checkout', '--', url, repo], url)
      if (result.code !== 0)
        throw new GitError('git clone', (result.stderr || result.stdout).trim())
    })
  }

  private source(githubRepo: string) {
    return githubSource(githubRepo, {
      env: this.env,
      credential: this.credential,
      gh: this.ghBin,
    })
  }

  /** Whether there is a token or a `gh` to open, read and edit this repository's pull requests. */
  async opensPullRequests(githubRepo: string): Promise<boolean> {
    return (await this.source(githubRepo)) !== null
  }

  /** A pull-request step: over the REST API with a token, else `gh`, else a GitError. */
  private async pullRequest<T>(
    githubRepo: string,
    command: string,
    api: (token: string) => Promise<T>,
    cli: (
      run: (args: string[], options: { cwd: string; input?: string }) => Promise<string>,
    ) => Promise<T>,
  ): Promise<T> {
    const from = await this.source(githubRepo)
    if (from === null)
      throw new GitError(`gh ${command}`, 'no GitHub token and no gh on this runner')
    if ('token' in from) return api(from.token)
    return cli((args, options) => this.run(from.gh, args, options))
  }

  /** Runs `step` once every step queued before it on `repo` has settled, whatever its outcome. */
  protected exclusive<T>(repo: string, step: () => Promise<T>): Promise<T> {
    const key = this.queueKey(repo)
    const result = (this.queues.get(key) ?? Promise.resolve()).then(step)
    const settled = result.catch(() => undefined)
    this.queues.set(key, settled)
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    return result
  }

  protected async run(
    cmd: string,
    args: string[],
    options: { cwd?: string; input?: string } = {},
  ): Promise<string> {
    if (cmd === this.ghBin) {
      const command = `${args[0] ?? ''} ${args[1] ?? ''}`
      if (!GH_COMMANDS.includes(command))
        throw new GitError(`gh ${args.join(' ')}`, `the board does not run gh ${command}`)
    }
    const result = await this.exec(cmd, args, options)
    if (result.code !== 0)
      throw new GitError(
        `${cmd === this.ghBin ? 'gh' : cmd} ${args.join(' ')}`,
        (result.stderr || result.stdout).trim(),
      )
    return result.stdout
  }

  /** Whether a failed command's account is to be named in the global git configuration. */
  protected readonly namesGlobally: boolean = false

  /** What a local git read answers, or null when it fails or has nothing to say. */
  private async answer(args: string[], cwd?: string): Promise<string | null> {
    try {
      const result = await this.exec('git', args, cwd === undefined ? {} : { cwd })
      return result.code === 0 ? result.stdout.trim() : null
    } catch {
      return null
    }
  }

  /** The github.com repository a command against origin will reach, after git's `insteadOf`. */
  private async target(args: string[], cloneUrl?: string): Promise<GithubRemote | null> {
    const url =
      cloneUrl === undefined
        ? await this.answer([
            ...args.slice(0, 2),
            'remote',
            'get-url',
            ...(args[2] === 'push' ? ['--push'] : []),
            'origin',
          ])
        : // Outside any repository: a clone reads no checkout's own configuration.
          await this.answer(['ls-remote', '--get-url', cloneUrl], tmpdir())
    return url === null ? null : githubRemote(url)
  }

  /**
   * The account a command against `remote` signs in with: the one the URL or git's configuration
   * names, else the repository owner's when git holds one (`given`, the setting that names it),
   * else `''`, and git chooses.
   */
  private async accountFor(
    remote: GithubRemote,
    args: string[],
    cloneUrl?: string,
  ): Promise<{ name: string; given: string[] }> {
    if (remote.user !== '') return { name: remote.user, given: [] }
    const read = ['config', '--get-urlmatch', 'credential.username', remote.url]
    const configured =
      cloneUrl === undefined
        ? await this.answer([...args.slice(0, 2), ...read])
        : await this.answer(read, tmpdir())
    if (configured !== null) return { name: configured, given: [] }
    const held = await this.account(remote.owner).catch(() => null)
    if (held === null) return { name: '', given: [] }
    const setting = `credential.https://github.com.username=${remote.owner}`
    return { name: remote.owner, given: ['-c', setting] }
  }

  /**
   * Runs a git command that reaches origin (`-C <dir> <subcommand> …`, or a clone of `cloneUrl`):
   * without a prompt, under the owner's account when git holds one, and with the sign-in
   * explanation after a failed command's own output.
   */
  protected async reach(args: string[], cloneUrl?: string): ReturnType<Exec> {
    const remote = await this.target(args, cloneUrl)
    const account = remote === null ? null : await this.accountFor(remote, args, cloneUrl)
    const result = await this.exec('git', [...NO_PROMPT, ...(account?.given ?? []), ...args], {
      unattended: true,
    })
    if (result.code === 0 || remote === null || account === null) return result
    const output = (result.stderr || result.stdout).trim()
    const dir = this.namesGlobally || cloneUrl !== undefined ? null : (args[1] ?? null)
    const added = signInExplanation(output, remote, account.name, dir)
    return added.length === 0 ? result : { ...result, stderr: [output, ...added].join('\n') }
  }

  /** `reach`, whose failure is a `GitError` naming the command without the runner's settings. */
  protected async reached(args: string[], cloneUrl?: string): Promise<string> {
    const result = await this.reach(args, cloneUrl)
    if (result.code !== 0)
      throw new GitError(`git ${args.join(' ')}`, (result.stderr || result.stdout).trim())
    return result.stdout
  }

  /** Fetches the base a run starts from; an origin without it is told in the board's words. */
  protected async fetchRequired(repo: string, base: string): Promise<void> {
    const command = `git -C ${repo} fetch origin ${base}`
    const result = await this.reach(['-C', repo, 'fetch', 'origin', base])
    if (result.code === 0) return
    const output = (result.stderr || result.stdout).trim()
    if (/couldn't find remote ref/i.test(output))
      throw new GitError(
        command,
        `origin of ${repo} has no branch ${base}: a run starts from origin/${base}, so push a first commit to ${base} on origin, then try again.`,
      )
    throw new GitError(command, output)
  }

  /**
   * For a Start task: gives an origin with no branch a first commit on `base`, empty, pushed
   * without force; the one time the board pushes to a base branch. Nothing when origin has the
   * base. Throws when origin has other branches only, or refuses the push while the base is still
   * absent. No local branch, index or working tree is touched.
   */
  startRepository(repo: string, base: string): Promise<void> {
    return this.exclusive(repo, async () => {
      const branches = async () =>
        (await this.reached(['-C', repo, 'ls-remote', '--heads', 'origin']))
          .split('\n')
          .flatMap((line) => line.split('\trefs/heads/')[1] ?? [])
      const there = await branches()
      if (there.includes(base)) return
      if (there.length > 0)
        throw new GitError(
          `git -C ${repo} ls-remote --heads origin`,
          `origin of ${repo} has no branch ${base}; its branches are ${there.sort().join(', ')}. The board gives a first commit only to a repository with no branch.`,
        )
      const tree = (await this.run('git', ['-C', repo, 'mktree'], { input: '' })).trim()
      const commit = (
        await this.run('git', [
          '-C',
          repo,
          'commit-tree',
          tree,
          '-m',
          'chore: start the repository',
        ])
      ).trim()
      try {
        await this.reached(['-C', repo, 'push', 'origin', `${commit}:refs/heads/${base}`])
      } catch (error) {
        // Someone pushed the base meanwhile: the run goes on from theirs.
        if (!(await branches()).includes(base)) throw error
      }
    })
  }

  /** A new branch from the remote's base, so the run never starts from local, unpushed work. */
  prepareWorktree(repo: string, base: string, branch: string, dir: string): Promise<void> {
    return this.exclusive(repo, async () => {
      await this.fetchRequired(repo, base)
      await this.prune(repo)
      await this.run('git', ['-C', repo, 'worktree', 'add', '-b', branch, dir, `origin/${base}`])
    })
  }

  /**
   * A continuing run's worktree: the branch as origin has it, never cut from the base. The local
   * branch is set to origin's head, whether or not it exists. Returns that head.
   */
  prepareContinuingWorktree(repo: string, branch: string, dir: string): Promise<string> {
    return this.exclusive(repo, async () => {
      await this.reached(['-C', repo, 'fetch', 'origin', branch])
      await this.prune(repo)
      const head = (await this.run('git', ['-C', repo, 'rev-parse', `origin/${branch}`])).trim()
      await this.run('git', ['-C', repo, 'worktree', 'add', '-B', branch, dir, `origin/${branch}`])
      return head
    })
  }

  /** A worktree on a branch that already exists, to bring a lost run's worktree back. */
  addWorktreeOnBranch(repo: string, branch: string, dir: string): Promise<void> {
    return this.exclusive(repo, async () => {
      await this.prune(repo)
      await this.run('git', ['-C', repo, 'worktree', 'add', dir, branch])
    })
  }

  /** Whether the project's repository holds a local branch of this name. */
  async branchExists(repo: string, branch: string): Promise<boolean> {
    const result = await this.exec(
      'git',
      ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      {},
    )
    return result.code === 0
  }

  /** A spec run's checkout: the remote's base, detached, since a draft pushes nothing. */
  prepareDetachedWorktree(repo: string, base: string, dir: string): Promise<void> {
    return this.exclusive(repo, async () => {
      await this.fetchRequired(repo, base)
      await this.prune(repo)
      await this.run('git', ['-C', repo, 'worktree', 'add', '--detach', dir, `origin/${base}`])
    })
  }

  /**
   * Fetches one branch of origin. `missing` when origin has no such branch; any other failure
   * (no network, no remote) throws, so a gone branch is told from a fetch that failed.
   */
  fetchBranch(repo: string, branch: string): Promise<'fetched' | 'missing'> {
    return this.exclusive(repo, async () => {
      const result = await this.reach(['-C', repo, 'fetch', 'origin', branch])
      if (result.code === 0) return 'fetched' as const
      const output = (result.stderr || result.stdout).trim()
      if (/couldn't find remote ref/i.test(output)) return 'missing' as const
      throw new GitError(`git -C ${repo} fetch origin ${branch}`, output)
    })
  }

  /**
   * The whole of what a pull request changes: `git diff --no-renames origin/<base>...origin/<branch>`,
   * uncut, and the changed paths from `git diff -z --name-only` over the same range. The owner's
   * colour, external diff and textconv settings are turned off: each would change the text.
   */
  async pullRequestDiff(
    repo: string,
    base: string,
    branch: string,
  ): Promise<{ diff: string; paths: string[] }> {
    const range = `origin/${base}...origin/${branch}`
    const plain = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames']
    const diff = await this.run('git', ['-C', repo, 'diff', ...plain, range])
    const names = await this.run('git', ['-C', repo, 'diff', '-z', '--name-only', ...plain, range])
    return { diff, paths: names.split('\0').filter((path) => path !== '') }
  }

  /** A detached worktree of a ref already fetched, such as `origin/<branch>`. */
  prepareDetachedRef(repo: string, ref: string, dir: string): Promise<void> {
    return this.exclusive(repo, async () => {
      await this.prune(repo)
      await this.run('git', ['-C', repo, 'worktree', 'add', '--detach', dir, ref])
    })
  }

  async newCommits(dir: string, base: string): Promise<number> {
    return Number(
      (await this.run('git', ['-C', dir, 'rev-list', '--count', `origin/${base}..HEAD`])).trim(),
    )
  }

  /**
   * The Verify diff: `origin/<base>...HEAD` with fixed flags, rename detection on and copy
   * detection off, whatever the owner's colour, external diff, textconv or `diff.renames` say.
   */
  diff(dir: string, base: string): Promise<string> {
    return this.run('git', ['-C', dir, 'diff', ...VERIFY_DIFF_FLAGS, `origin/${base}...HEAD`])
  }

  /** The paths of `diff`, one per `diff --git` section: the new path of a renamed file. */
  async diffPaths(dir: string, base: string): Promise<string[]> {
    const names = await this.run('git', [
      '-C',
      dir,
      'diff',
      '-z',
      '--name-only',
      ...VERIFY_DIFF_FLAGS,
      `origin/${base}...HEAD`,
    ])
    return names.split('\0').filter((path) => path !== '')
  }

  /**
   * What the branch changed, as paths relative to the worktree root: `committed` is the net
   * difference from the merge-base with `origin/<base>`; `uncommitted` is staged, unstaged and
   * untracked (never ignored) paths, and `untracked` those of them git does not track. Every
   * listing runs with `-z`, so a path comes back exactly as stored, never quoted.
   */
  async changedPaths(
    dir: string,
    base: string,
  ): Promise<{
    mergeBase: string
    committed: string[]
    uncommitted: string[]
    untracked: string[]
  }> {
    const root = (await this.run('git', ['-C', dir, 'rev-parse', '--show-toplevel'])).trim()
    const list = async (args: string[]) =>
      (await this.run('git', ['-C', root, ...args])).split('\0').filter((p) => p !== '')
    const mergeBase = (
      await this.run('git', ['-C', root, 'merge-base', 'HEAD', `origin/${base}`])
    ).trim()
    const committed = await list(['diff', '-z', '--name-only', '--no-renames', mergeBase, 'HEAD'])
    const tracked = await list(['diff', '-z', '--name-only', '--no-renames', 'HEAD'])
    const untracked = await list(['ls-files', '-z', '--others', '--exclude-standard'])
    return {
      mergeBase,
      committed: [...new Set(committed)].sort(),
      uncommitted: [...new Set([...tracked, ...untracked])].sort(),
      untracked,
    }
  }

  /** Every path `commit` holds, relative to the worktree root, as stored. */
  async pathsAt(dir: string, commit: string): Promise<string[]> {
    const args = ['-C', dir, 'ls-tree', '-r', '-z', '--name-only', '--full-tree', commit]
    return (await this.run('git', args)).split('\0').filter((p) => p !== '')
  }

  /**
   * A file's text at `HEAD`, or null when `HEAD` does not hold it. Paths are root-relative. Any
   * other failure is a `GitError`, so a broken repository is not read as a missing file.
   */
  async fileAtHead(dir: string, path: string): Promise<string | null> {
    const entry = await this.run('git', [
      '-C',
      dir,
      '--literal-pathspecs',
      'ls-tree',
      'HEAD',
      '--',
      path,
    ])
    if (entry === '') return null
    return this.run('git', ['-C', dir, 'show', `HEAD:${path}`])
  }

  /** The remote's current base, fetched into `origin/<base>` of the project's repository. */
  async fetchBase(repo: string, base: string): Promise<void> {
    await this.exclusive(repo, () => this.fetchRequired(repo, base))
  }

  /**
   * Undoes every uncommitted path (staged, unstaged, untracked; never ignored): a path HEAD
   * tracks goes back to its content at HEAD, in the index and the working tree; a path HEAD
   * does not track is unstaged and deleted. Paths travel on stdin, NUL-separated, so a long
   * list never meets the argument limit and a name is taken literally.
   */
  async undoUncommitted(dir: string, base: string, only?: string[]): Promise<void> {
    const found = (await this.changedPaths(dir, base)).uncommitted
    const wanted = only === undefined ? null : new Set(only)
    const uncommitted = wanted === null ? found : found.filter((p) => wanted.has(p))
    if (uncommitted.length === 0) return
    const inHead = new Set(
      (await this.run('git', ['-C', dir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD']))
        .split('\0')
        .filter((p) => p !== ''),
    )
    const tracked = uncommitted.filter((p) => inHead.has(p))
    const others = uncommitted.filter((p) => !inHead.has(p))
    const stdin = (paths: string[]) => paths.map((p) => `${p}\0`).join('')
    const literal = ['--literal-pathspecs', '-C', dir]
    if (tracked.length > 0)
      await this.run(
        'git',
        [
          ...literal,
          'restore',
          '--source=HEAD',
          '--staged',
          '--worktree',
          '--pathspec-from-file=-',
          '--pathspec-file-nul',
        ],
        { input: stdin(tracked) },
      )
    if (others.length > 0) {
      await this.run(
        'git',
        [...literal, 'reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { input: stdin(others) },
      )
      for (const p of others) rmSync(join(dir, p), { recursive: true, force: true })
    }
  }

  /**
   * The gitignored paths the worktree holds, root-relative: an ignored directory is one entry,
   * with a trailing slash. Listed with `-z`, so a name comes back exactly as stored.
   */
  async ignoredPaths(dir: string): Promise<string[]> {
    const root = (await this.run('git', ['-C', dir, 'rev-parse', '--show-toplevel'])).trim()
    return (
      await this.run('git', [
        '-C',
        root,
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
      ])
    )
      .split('\0')
      .filter((p) => p !== '')
      .sort()
  }

  /** Removes ignored paths, recursively; a path that leads outside the worktree is skipped. */
  async removeIgnored(dir: string, paths: string[]): Promise<void> {
    const root = resolve(dir)
    for (const p of paths) {
      const target = resolve(root, p)
      const inside = relative(root, target)
      if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) continue
      rmSync(target, { recursive: true, force: true })
    }
  }

  /** Moves the run's branch to the fetched base; fails when the branch holds commits of its own. */
  async fastForward(dir: string, base: string): Promise<void> {
    await this.run('git', ['-C', dir, 'merge', '--ff-only', `origin/${base}`])
  }

  async commitCount(dir: string, from: string, to: string): Promise<number> {
    return Number(
      (await this.run('git', ['-C', dir, 'rev-list', '--count', `${from}..${to}`])).trim(),
    )
  }

  /** The paths that differ between two commits, sorted. */
  async changedBetween(dir: string, from: string, to: string): Promise<string[]> {
    const out = await this.run('git', [
      '-C',
      dir,
      'diff',
      '-z',
      '--name-only',
      '--no-renames',
      from,
      to,
    ])
    return [...new Set(out.split('\0').filter((p) => p !== ''))].sort()
  }

  /** The merge-base of HEAD and `origin/<base>`. */
  async mergeBase(dir: string, base: string): Promise<string> {
    return (await this.run('git', ['-C', dir, 'merge-base', 'HEAD', `origin/${base}`])).trim()
  }

  /** A ref's commit. */
  async revParse(dir: string, ref: string): Promise<string> {
    return (await this.run('git', ['-C', dir, 'rev-parse', '--verify', ref])).trim()
  }

  /** Whether `origin/<base>` is an ancestor of HEAD; any failure other than "no" is a `GitError`. */
  async baseIsAncestor(dir: string, base: string): Promise<boolean> {
    const args = ['-C', dir, 'merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']
    const result = await this.exec('git', args, {})
    if (result.code === 0) return true
    if (result.code === 1) return false
    throw new GitError(`git ${args.join(' ')}`, (result.stderr || result.stdout).trim())
  }

  /** The paths a rebase or merge left unmerged, sorted. */
  async unmergedPaths(dir: string): Promise<string[]> {
    const out = await this.run('git', ['-C', dir, 'diff', '-z', '--name-only', '--diff-filter=U'])
    return [...new Set(out.split('\0').filter((p) => p !== ''))].sort()
  }

  /**
   * Rebases the branch onto `origin/<base>`. A conflict leaves the rebase in progress and returns
   * the unmerged paths; any other failure is a `GitError`.
   */
  async rebase(dir: string, base: string): Promise<{ conflicts: string[] }> {
    const args = ['-C', dir, 'rebase', `origin/${base}`]
    const result = await this.exec('git', args, {})
    if (result.code === 0) return { conflicts: [] }
    const conflicts = await this.unmergedPaths(dir).catch(() => [])
    if (conflicts.length > 0) return { conflicts }
    throw new GitError(`git ${args.join(' ')}`, (result.stderr || result.stdout).trim())
  }

  async rebaseAbort(dir: string): Promise<void> {
    await this.run('git', ['-C', dir, 'rebase', '--abort'])
  }

  /**
   * The rebase in progress for `branch` in this worktree, found through `git rev-parse
   * --git-path` (a linked worktree's `.git` is a file), or null.
   */
  async rebaseInProgress(dir: string, branch: string): Promise<{ onto: string } | null> {
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const path = resolve(
        dir,
        (await this.run('git', ['-C', dir, 'rev-parse', '--git-path', name])).trim(),
      )
      const read = (file: string): string | null => {
        try {
          return readFileSync(join(path, file), 'utf8').trim()
        } catch {
          return null
        }
      }
      if (read('head-name') !== `refs/heads/${branch}`) continue
      const onto = read('onto')
      if (onto !== null) return { onto }
    }
    return null
  }

  /** The commits in `from..to`, newest first, each as the abbreviated sha git prints and its subject. */
  async logRange(
    dir: string,
    from: string,
    to: string,
  ): Promise<{ sha: string; subject: string }[]> {
    const out = await this.run('git', [
      '-C',
      dir,
      'log',
      '--abbrev-commit',
      '--format=%h%x09%s',
      `${from}..${to}`,
    ])
    return out
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => {
        const [sha = '', ...rest] = l.split('\t')
        return { sha, subject: rest.join('\t') }
      })
  }

  async push(dir: string, branch: string): Promise<void> {
    await this.reached(['-C', dir, 'push', '-u', 'origin', branch])
  }

  /** A push of the local branch to a remote name: the plain push when they match, never forced. */
  async pushTo(dir: string, local: string, remote: string): Promise<void> {
    if (remote === local) return this.push(dir, local)
    await this.reached(['-C', dir, 'push', '-u', 'origin', `${local}:${remote}`])
  }

  /**
   * The name to push a run's branch to on origin: `name` itself when origin has no such branch,
   * else the first of `name-2`, `name-3`, … it lacks. Exact names only; a failed listing throws.
   */
  async freeBranchName(repo: string, name: string): Promise<string> {
    const there = new Set(
      (await this.reached(['-C', repo, 'ls-remote', '--heads', 'origin']))
        .split('\n')
        .flatMap((line) => line.split('\trefs/heads/')[1] ?? []),
    )
    if (!there.has(name)) return name
    for (let n = 2; ; n++) if (!there.has(`${name}-${n}`)) return `${name}-${n}`
  }

  /**
   * Where the run's push goes: `remote` when origin lacks it, or its tip is the run's own, that
   * is HEAD itself or an ancestor of HEAD that the base does not already hold. Otherwise the
   * branch is someone else's, and the free name for `local` is returned with `changed` set.
   * A failed fetch throws.
   */
  async resolveRemoteName(
    repo: string,
    dir: string,
    local: string,
    remote: string,
    base: string,
  ): Promise<{ name: string; changed: boolean }> {
    if ((await this.fetchBranch(repo, remote)) === 'missing')
      return { name: remote, changed: false }
    await this.fetchBase(repo, base)
    const tip = (
      await this.run('git', ['-C', dir, 'rev-parse', '--verify', `origin/${remote}`])
    ).trim()
    const head = (await this.run('git', ['-C', dir, 'rev-parse', '--verify', 'HEAD'])).trim()
    const within = async (ancestor: string, of: string) => {
      const args = ['-C', dir, 'merge-base', '--is-ancestor', ancestor, of]
      const result = await this.exec('git', args, {})
      if (result.code === 0) return true
      if (result.code === 1) return false
      throw new GitError(`git ${args.join(' ')}`, (result.stderr || result.stdout).trim())
    }
    const own =
      tip === head || ((await within(tip, head)) && !(await within(tip, `origin/${base}`)))
    if (own) return { name: remote, changed: false }
    return { name: await this.freeBranchName(repo, local), changed: true }
  }

  /** A continuing run's push: forced only if the remote branch is still at `expected`. */
  async pushLeased(dir: string, branch: string, expected: string): Promise<void> {
    await this.reached([
      '-C',
      dir,
      'push',
      `--force-with-lease=refs/heads/${branch}:${expected}`,
      '-u',
      'origin',
      branch,
    ])
  }

  /** The state of a pull request on GitHub: OPEN, MERGED or CLOSED. */
  prState(dir: string, pr: { githubRepo: string; number: number }): Promise<string> {
    return this.pullRequest(
      pr.githubRepo,
      'pr view',
      (token) => this.github.state(token, pr.githubRepo, pr.number),
      async (gh) => {
        const out = await gh(
          ['pr', 'view', String(pr.number), '--repo', pr.githubRepo, '--json', 'state'],
          { cwd: dir },
        )
        return (JSON.parse(out) as { state: string }).state
      },
    )
  }

  /** Rewrites the body of a pull request. */
  editPrBody(dir: string, pr: { githubRepo: string; number: number; body: string }): Promise<void> {
    return this.pullRequest(
      pr.githubRepo,
      'pr edit',
      (token) => this.github.editBody(token, pr.githubRepo, pr.number, pr.body),
      async (gh) => {
        await gh(['pr', 'edit', String(pr.number), '--repo', pr.githubRepo, '--body-file', '-'], {
          cwd: dir,
          input: pr.body,
        })
      },
    )
  }

  createPr(
    dir: string,
    pr: { githubRepo: string; base: string; branch: string; title: string; body: string },
  ): Promise<{ number: number; url: string }> {
    return this.pullRequest(
      pr.githubRepo,
      'pr create',
      (token) =>
        this.github.create(token, pr.githubRepo, {
          title: pr.title,
          head: pr.branch,
          base: pr.base,
          body: pr.body,
        }),
      async (gh) => {
        const out = await gh(
          [
            'pr',
            'create',
            '--repo',
            pr.githubRepo,
            '--base',
            pr.base,
            '--head',
            pr.branch,
            '--title',
            pr.title,
            '--body-file',
            '-',
          ],
          { cwd: dir, input: pr.body },
        )
        const url = out.trim().split('\n').at(-1) ?? ''
        const match = /\/pull\/(\d+)$/.exec(url)
        if (match?.[1] === undefined)
          throw new GitError('gh pr create', `no pull request URL in: ${out.trim()}`)
        return { number: Number(match[1]), url }
      },
    )
  }

  async head(dir: string): Promise<string> {
    return (await this.run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim()
  }

  async currentBranch(dir: string): Promise<string> {
    return (await this.run('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  }

  /** A worktree's commits are in its repository already; a clone keeps them in its mirror. */
  keepBranch(): Promise<void> {
    return Promise.resolve()
  }

  /** A run's own branch, so a resumed `prepare` can create it afresh. */
  async deleteBranch(repo: string, branch: string): Promise<void> {
    await this.exclusive(repo, () => this.run('git', ['-C', repo, 'branch', '-D', branch]))
  }

  /** The open pull request for `branch`, if a run that stopped after opening one left it. */
  findPr(
    dir: string,
    pr: { githubRepo: string; branch: string },
  ): Promise<{ number: number; url: string } | null> {
    return this.pullRequest(
      pr.githubRepo,
      'pr list',
      (token) => this.github.findOpen(token, pr.githubRepo, pr.branch),
      async (gh) => {
        const out = await gh(
          [
            'pr',
            'list',
            '--repo',
            pr.githubRepo,
            '--head',
            pr.branch,
            '--state',
            'open',
            '--json',
            'number,url',
          ],
          { cwd: dir },
        )
        const [open] = JSON.parse(out) as { number: number; url: string }[]
        return open ?? null
      },
    )
  }

  async removeWorktree(repo: string, dir: string): Promise<void> {
    await this.exclusive(repo, () =>
      this.run('git', ['-C', repo, 'worktree', 'remove', '--force', dir]),
    )
  }

  /** Forgets worktrees whose directory is gone, so one can be made again at the same path. */
  async pruneWorktrees(repo: string): Promise<void> {
    await this.exclusive(repo, () => this.prune(repo))
  }

  /** The prune itself, for steps that already hold the repository. */
  private async prune(repo: string): Promise<void> {
    await this.run('git', ['-C', repo, 'worktree', 'prune'])
  }
}
