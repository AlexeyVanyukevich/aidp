import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Exec } from './exec.js'
import { Git, GitError } from './git.js'

/** A project as an isolated run knows it: where its mirror is, and what it mirrors. */
export interface Mirrored {
  key: string
  repo_path: string
  github_repo?: string | undefined
}

export interface IsolatedOptions {
  home: string
  /** The run's clone, at the path a worktree of the run would have. */
  worktree: string
  project: Mirrored
  /** The projects the run's linked checkouts are of. */
  links: readonly Mirrored[]
}

/** No git step on the runner's machine runs a hook, or a file monitor, a clone's config names. */
export const hookless =
  (exec: Exec): Exec =>
  (cmd, args, options) =>
    exec(
      cmd,
      cmd === 'git'
        ? ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]
        : args,
      options,
    )

/** `owner/name` of a remote URL or a repository name, in one case: GitHub ignores it. */
const repository = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split(/[/:\\]/)
    .slice(-2)
    .join('/')
    .toLowerCase()

/**
 * The git of one isolated run. Where a plain run adds a worktree to the project's repository, this
 * makes a self-contained clone from the board's own mirror, `<home>/repos/<KEY>`, so nothing is
 * written to a repository path that is not the mirror. A method given a project's repository path
 * works on its mirror; one given a checkout works on that checkout.
 */
export class IsolatedGit extends Git {
  constructor(
    base: Git,
    private readonly run_: IsolatedOptions,
  ) {
    const parts = base.parts()
    super(hookless(parts.exec), parts.ghBin, parts.disk, parts.cloneBase, parts.access)
    // One queue for both: a mirror may be a repository the plain git also works on.
    this.queues = parts.queues
  }

  /** A run's clone and its mirror are the runner's own: an account is named for the machine. */
  protected override readonly namesGlobally = true

  private of(repo: string): Mirrored {
    const all = [this.run_.project, ...this.run_.links]
    const found = all.find((p) => p.repo_path === repo)
    if (found === undefined) throw new GitError(`mirror of ${repo}`, 'not a project of this run')
    return found
  }

  private mirrorOf(repo: string): string {
    return join(this.run_.home, 'repos', this.of(repo).key)
  }

  private urlOf(githubRepo: string): string {
    return `${this.cloneBase}/${githubRepo}.git`
  }

  /** Makes the project's mirror, or reuses the folder when it mirrors the same repository. */
  override ensureClone(project: {
    repo_path: string
    github_repo?: string | undefined
  }): Promise<void> {
    const name = project.github_repo ?? this.of(project.repo_path).github_repo
    if (name === undefined) return Promise.resolve()
    const mirror = this.mirrorOf(project.repo_path)
    return this.exclusive(mirror, async () => {
      if (existsSync(join(mirror, '.git'))) {
        const url = await this.run('git', ['-C', mirror, 'config', 'remote.origin.url'])
        if (repository(url) !== repository(name))
          throw new GitError(`mirror ${mirror}`, `it holds another repository, ${url.trim()}`)
        return
      }
      mkdirSync(dirname(mirror), { recursive: true })
      const url = this.urlOf(name)
      await this.reached(
        ['clone', '--no-checkout', '-c', 'core.autocrlf=false', '--', url, mirror],
        url,
      )
    })
  }

  /**
   * A clone of the mirror at `dir`, holding its own objects: `origin` is GitHub, and its
   * remote-tracking refs are the mirror's. A failure leaves no folder behind.
   */
  private async clone(
    repo: string,
    dir: string,
    checkout: string[],
    branch?: string,
  ): Promise<void> {
    const mirror = this.mirrorOf(repo)
    const name = this.of(repo).github_repo
    const url =
      name === undefined
        ? (await this.run('git', ['-C', mirror, 'config', 'remote.origin.url'])).trim()
        : this.urlOf(name)
    if (existsSync(dir) && readdirSync(dir).length > 0)
      throw new GitError(`git clone ${dir}`, `${dir} already exists and is not empty`)
    try {
      mkdirSync(dirname(dir), { recursive: true })
      await this.run('git', ['init', '-q', dir])
      const inside = (...args: string[]) => this.run('git', ['-C', dir, ...args])
      await inside('config', 'core.autocrlf', 'false')
      await inside('remote', 'add', 'origin', url)
      await inside(
        'fetch',
        '-q',
        mirror,
        '+refs/remotes/origin/*:refs/remotes/origin/*',
        '+refs/tags/*:refs/tags/*',
        ...(branch === undefined ? [] : [`+refs/heads/${branch}:refs/heads/${branch}`]),
      )
      await inside('checkout', '-q', ...checkout)
    } catch (error) {
      rmSync(dir, { recursive: true, force: true })
      throw error
    }
  }

  override startRepository(repo: string, base: string): Promise<void> {
    return super.startRepository(this.mirrorOf(repo), base)
  }

  override prepareWorktree(repo: string, base: string, branch: string, dir: string): Promise<void> {
    const mirror = this.mirrorOf(repo)
    return this.exclusive(mirror, async () => {
      await this.fetchRequired(mirror, base)
      await this.clone(repo, dir, ['-b', branch, `origin/${base}`])
    })
  }

  override prepareContinuingWorktree(repo: string, branch: string, dir: string): Promise<string> {
    const mirror = this.mirrorOf(repo)
    return this.exclusive(mirror, async () => {
      // Every branch first, so the clone's base is GitHub's; then the continued one by name,
      // which fails when GitHub no longer has it.
      await this.reached(['-C', mirror, 'fetch', 'origin'])
      await this.reached(['-C', mirror, 'fetch', 'origin', branch])
      await this.clone(repo, dir, ['-b', branch, `origin/${branch}`])
      return this.head(dir)
    })
  }

  override addWorktreeOnBranch(repo: string, branch: string, dir: string): Promise<void> {
    return this.exclusive(this.mirrorOf(repo), () => this.clone(repo, dir, [branch], branch))
  }

  override branchExists(repo: string, branch: string): Promise<boolean> {
    return super.branchExists(this.mirrorOf(repo), branch)
  }

  override prepareDetachedWorktree(repo: string, base: string, dir: string): Promise<void> {
    const mirror = this.mirrorOf(repo)
    return this.exclusive(mirror, async () => {
      await this.fetchRequired(mirror, base)
      await this.clone(repo, dir, ['--detach', `origin/${base}`])
    })
  }

  override prepareDetachedRef(repo: string, ref: string, dir: string): Promise<void> {
    return this.exclusive(this.mirrorOf(repo), () => this.clone(repo, dir, ['--detach', ref]))
  }

  /** The mirror's fetch of a branch, brought on into the run's clone when it is this project's. */
  private async bringOn(repo: string, branch: string): Promise<void> {
    const dir = this.run_.worktree
    if (repo !== this.run_.project.repo_path || !existsSync(join(dir, '.git'))) return
    await this.run('git', [
      '-C',
      dir,
      'fetch',
      '-q',
      this.mirrorOf(repo),
      `+refs/remotes/origin/${branch}:refs/remotes/origin/${branch}`,
    ])
  }

  override async fetchBase(repo: string, base: string): Promise<void> {
    await super.fetchBase(this.mirrorOf(repo), base)
    await this.bringOn(repo, base)
  }

  override async fetchBranch(repo: string, branch: string): Promise<'fetched' | 'missing'> {
    const fetched = await super.fetchBranch(this.mirrorOf(repo), branch)
    if (fetched === 'fetched') await this.bringOn(repo, branch)
    return fetched
  }

  override freeBranchName(repo: string, name: string): Promise<string> {
    return super.freeBranchName(this.mirrorOf(repo), name)
  }

  override pullRequestDiff(repo: string, base: string, branch: string) {
    return super.pullRequestDiff(this.mirrorOf(repo), base, branch)
  }

  /** Copies the branches of a clone into its project's mirror, under the same names. */
  private async keep(mirror: string, dir: string): Promise<void> {
    if (!existsSync(join(dir, '.git'))) return
    const heads = (
      await this.run('git', ['-C', dir, 'for-each-ref', '--format=%(refname)', 'refs/heads'])
    )
      .split('\n')
      .filter((ref) => ref !== '')
    // The mirror's own checked-out branch is never the run's, and git refuses to fetch into it.
    const own = (await this.run('git', ['-C', mirror, 'symbolic-ref', 'HEAD'])).trim()
    const specs = heads.filter((ref) => ref !== own).map((ref) => `+${ref}:${ref}`)
    if (specs.length > 0) await this.run('git', ['-C', mirror, 'fetch', '-q', dir, ...specs])
  }

  /** Keeps the run's commits in the mirror: at a pause, a block and the run's end. */
  override keepBranch(): Promise<void> {
    const mirror = this.mirrorOf(this.run_.project.repo_path)
    return this.exclusive(mirror, () => this.keep(mirror, this.run_.worktree))
  }

  /** Removes a clone; its branches go into the mirror first, so unpushed commits are kept. */
  override removeWorktree(repo: string, dir: string): Promise<void> {
    const mirror = this.mirrorOf(repo)
    return this.exclusive(mirror, async () => {
      await this.keep(mirror, dir)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
  }

  /** A clone is in no repository's worktree list. */
  override pruneWorktrees(): Promise<void> {
    return Promise.resolve()
  }

  override deleteBranch(repo: string, branch: string): Promise<void> {
    return super.deleteBranch(this.mirrorOf(repo), branch)
  }
}
