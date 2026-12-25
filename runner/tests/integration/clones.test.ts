import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IsolatedGit } from '../../src/clone.js'
import { realExec } from '../../src/exec.js'
import { Git } from '../../src/git.js'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()

function commit(dir: string, file: string): string {
  writeFileSync(join(dir, file), `${file}\n`)
  git(dir, 'add', file)
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', file)
  return git(dir, 'rev-parse', 'HEAD')
}

/** A bare repository standing for GitHub, a project's own clone of it, and a board home. */
function world() {
  const root = mkdtempSync(join(tmpdir(), 'clones-'))
  made.push(root)
  const origins = join(root, 'github')
  const origin = join(origins, 'owner', 'app.git')
  mkdirSync(origin, { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  const seed = join(root, 'seed')
  execFileSync('git', ['clone', '-q', origin, seed], { stdio: 'pipe' })
  git(seed, 'config', 'core.autocrlf', 'false')
  git(seed, 'checkout', '-q', '-B', 'main')
  commit(seed, 'base')
  git(seed, 'push', '-q', 'origin', 'main')
  git(seed, 'checkout', '-q', '-b', 'sent-back')
  const sentBack = commit(seed, 'earlier')
  git(seed, 'push', '-q', 'origin', 'sent-back')
  const own = join(root, 'own')
  execFileSync('git', ['clone', '-q', origin, own], { stdio: 'pipe' })
  git(own, 'fetch', '-q', 'origin')
  // The project's own clone falls behind: the run must still get GitHub's base.
  git(seed, 'checkout', '-q', 'main')
  const base = commit(seed, 'newer')
  git(seed, 'push', '-q', 'origin', 'main')

  const home = join(root, 'home')
  const worktree = join(home, 'worktrees', 'run-1')
  const project = { key: 'APP', repo_path: own, github_repo: 'owner/app' }
  const link = { key: 'LIB', repo_path: join(root, 'lib-own'), github_repo: 'owner/app' }
  const shared = new Git(realExec, null, undefined, origins)
  const isolated = new IsolatedGit(shared, { home, worktree, project, links: [link] })
  const untouched = () => ({
    refs: git(own, 'for-each-ref'),
    worktrees: git(own, 'worktree', 'list'),
    fetchHead: existsSync(join(own, '.git', 'FETCH_HEAD'))
      ? readFileSync(join(own, '.git', 'FETCH_HEAD'), 'utf8')
      : null,
  })
  return {
    root,
    origins,
    origin,
    own,
    home,
    worktree,
    project,
    link,
    isolated,
    base,
    sentBack,
    untouched,
  }
}
type World = ReturnType<typeof world>

interface Row {
  name: string
  prepare: (w: World) => Promise<string>
  head: (w: World) => string
  branch: string
}

const rows: Row[] = [
  {
    name: 'a spec run',
    prepare: async (w) => {
      await w.isolated.prepareDetachedWorktree(w.own, 'main', w.worktree)
      return w.worktree
    },
    head: (w) => w.base,
    branch: 'HEAD',
  },
  {
    name: 'a delivery run',
    prepare: async (w) => {
      await w.isolated.prepareWorktree(w.own, 'main', 'feat/x', w.worktree)
      return w.worktree
    },
    head: (w) => w.base,
    branch: 'feat/x',
  },
  {
    name: 'a send-back',
    prepare: async (w) => {
      await w.isolated.prepareContinuingWorktree(w.own, 'sent-back', w.worktree)
      return w.worktree
    },
    head: (w) => w.sentBack,
    branch: 'sent-back',
  },
  {
    name: 'a linked checkout',
    prepare: async (w) => {
      const path = join(`${w.worktree}-linked`, 'LIB')
      await w.isolated.ensureClone(w.link)
      await w.isolated.prepareDetachedWorktree(w.link.repo_path, 'main', path)
      return path
    },
    head: (w) => w.base,
    branch: 'HEAD',
  },
]

describe('an isolated run’s clone', () => {
  it.each(rows)('is self-contained for $name (AC15)', async (row) => {
    const w = world()
    const before = w.untouched()
    await w.isolated.ensureClone(w.project)
    const dir = await row.prepare(w)

    expect(existsSync(join(dir, '.git', 'objects', 'info', 'alternates'))).toBe(false)
    expect(git(dir, 'remote', 'get-url', 'origin')).toBe(`${w.origins}/owner/app.git`)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(row.head(w))
    expect(git(dir, 'rev-parse', 'origin/main')).toBe(w.base)
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(row.branch)
    expect(git(dir, 'config', 'core.autocrlf')).toBe('false')
    expect(git(dir, 'status', '--porcelain')).toBe('')
    const key = row.name === 'a linked checkout' ? 'LIB' : 'APP'
    expect(existsSync(join(w.home, 'repos', key, '.git'))).toBe(true)
    expect(w.untouched()).toEqual(before)
  })

  it('has GitHub’s base for a send-back when the mirror was made earlier', async () => {
    const w = world()
    await w.isolated.ensureClone(w.project)
    const seed = join(w.root, 'seed')
    const later = commit(seed, 'after-the-mirror')
    git(seed, 'push', '-q', 'origin', 'main')

    await w.isolated.prepareContinuingWorktree(w.own, 'sent-back', w.worktree)

    expect(git(w.worktree, 'rev-parse', 'origin/main')).toBe(later)
  })

  it('is made again from the mirror with the commits kept at a pause', async () => {
    const w = world()
    await w.isolated.ensureClone(w.project)
    await w.isolated.prepareWorktree(w.own, 'main', 'feat/x', w.worktree)
    const head = commit(w.worktree, 'work')
    await w.isolated.keepBranch()
    rmSync(w.worktree, { recursive: true, force: true })

    expect(await w.isolated.branchExists(w.own, 'feat/x')).toBe(true)
    expect(await w.isolated.branchExists(w.own, 'feat/gone')).toBe(false)
    await w.isolated.addWorktreeOnBranch(w.own, 'feat/x', w.worktree)
    expect(git(w.worktree, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(w.worktree, 'rev-parse', 'origin/main')).toBe(w.base)
    expect(existsSync(join(w.worktree, '.git', 'objects'))).toBe(true)
  })

  it('refuses a mirror folder that holds another repository', async () => {
    const w = world()
    const mirror = join(w.home, 'repos', 'APP')
    mkdirSync(mirror, { recursive: true })
    execFileSync('git', ['init', '-q', mirror])
    git(mirror, 'remote', 'add', 'origin', 'https://github.com/someone/else.git')
    await expect(w.isolated.ensureClone(w.project)).rejects.toThrow('another repository')
  })

  it('runs no hook of the clone’s on a rebase, a push or a removal (AC16)', async () => {
    const w = world()
    await w.isolated.ensureClone(w.project)
    await w.isolated.prepareWorktree(w.own, 'main', 'feat/x', w.worktree)
    const hooks = join(w.root, 'hooks')
    const ran = join(w.root, 'hook-ran').replaceAll('\\', '/')
    mkdirSync(hooks)
    for (const name of ['pre-rebase', 'pre-push', 'post-checkout', 'reference-transaction']) {
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> "${ran}"\nexit 1\n`)
      chmodSync(join(hooks, name), 0o755)
    }
    commit(w.worktree, 'work')
    git(w.worktree, 'config', 'core.hooksPath', hooks.replaceAll('\\', '/'))
    git(w.worktree, 'config', 'user.name', 't')
    git(w.worktree, 'config', 'user.email', 't@t')
    const seed = join(w.root, 'seed')
    commit(seed, 'moved-on')
    git(seed, 'push', '-q', 'origin', 'main')

    await w.isolated.fetchBase(w.own, 'main')
    expect(await w.isolated.rebase(w.worktree, 'main')).toEqual({ conflicts: [] })
    await w.isolated.push(w.worktree, 'feat/x')
    expect(git(w.origin, 'rev-parse', 'feat/x')).toBe(git(w.worktree, 'rev-parse', 'HEAD'))
    // A failed run's commit that never reached origin.
    writeFileSync(join(w.worktree, 'unpushed'), 'x\n')
    git(w.worktree, 'add', 'unpushed')
    git(w.worktree, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'unpushed')
    const unpushed = git(w.worktree, 'rev-parse', 'HEAD')
    await w.isolated.removeWorktree(w.own, w.worktree)

    expect(existsSync(w.worktree)).toBe(false)
    expect(existsSync(ran)).toBe(false)
    expect(git(join(w.home, 'repos', 'APP'), 'rev-parse', 'refs/heads/feat/x')).toBe(unpushed)
  })
})
