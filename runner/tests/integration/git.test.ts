import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type Exec, realExec } from '../../src/exec.js'
import { Git, GitError } from '../../src/git.js'
import { diffSections } from '../../src/pr-diff.js'
import { fakeGh } from '../fake/programs.js'
import { asGitWrites, pushToMain, targetRepository, useTestGitIdentity } from './target-repo.js'

const FAKE_GH = fakeGh()
const WINDOWS = process.platform === 'win32'
/** Names git quotes, or a shell would expand. Windows refuses `"` and `*` in a name. */
const QUOTED = WINDOWS ? "notes/ünï 'q' #.txt" : 'notes/ünï "q".txt'
const GLOB = WINDOWS ? "[g] 'x' #.glob" : '*.glob'
const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8' })

beforeAll(useTestGitIdentity)

describe('Git', () => {
  it('takes a run from a fresh worktree to a pushed branch and a pull request', async () => {
    const { remote, repo } = targetRepository()
    // No token either: neither the machine's environment nor its git credential is read.
    const subject = new Git(realExec, FAKE_GH, undefined, undefined, {
      env: {},
      credential: async () => null,
    })
    const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')

    await subject.prepareWorktree(repo, 'main', 'board/PAY-1-r1', worktree)
    expect(readFileSync(join(worktree, 'src/retry.ts'), 'utf8')).toContain('delays')
    expect(await subject.newCommits(worktree, 'main')).toBe(0)

    writeFileSync(join(worktree, 'src/retry.ts'), 'export const delays = [1, 2, 4]\n')
    git(['commit', '-q', '-am', 'back off'], worktree)
    expect(await subject.newCommits(worktree, 'main')).toBe(1)
    expect(await subject.diff(worktree, 'main')).toContain('+export const delays = [1, 2, 4]')

    await subject.push(worktree, 'board/PAY-1-r1')
    expect(git(['ls-remote', remote, 'board/PAY-1-r1'])).toContain('refs/heads/board/PAY-1-r1')

    const log = join(tmpdir(), `gh-${Date.now()}.log`)
    process.env.FAKE_GH_LOG = log
    expect(
      await subject.createPr(worktree, {
        githubRepo: 'owner/pay',
        base: 'main',
        branch: 'board/PAY-1-r1',
        title: 'PAY-1: Retry',
        body: 'report',
      }),
    ).toEqual({ number: 7, url: 'https://github.com/owner/pay/pull/7' })
    expect(readFileSync(log, 'utf8')).toContain(
      'pr create --repo owner/pay --base main --head board/PAY-1-r1 --title PAY-1: Retry --body-file -',
    )

    await subject.removeWorktree(repo, worktree)
    expect(existsSync(worktree)).toBe(false)
  })

  // Slice 3 spec §5: a spec run reads the code and pushes nothing, so it needs no branch.
  it('checks out a spec run’s worktree at the remote’s base, with no branch', async () => {
    const { repo } = targetRepository()
    const subject = new Git(realExec, FAKE_GH)
    const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'draft')

    await subject.prepareDetachedWorktree(repo, 'main', worktree)

    expect(readFileSync(join(worktree, 'src/retry.ts'), 'utf8')).toContain('delays')
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree).trim()).toBe('HEAD')
    expect(git(['branch', '--format=%(refname:short)'], repo).trim()).toBe('main')
    await subject.removeWorktree(repo, worktree)
    expect(existsSync(worktree)).toBe(false)
  })

  describe('the Verify diff and its path listing', () => {
    const BODY = `${Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i}`).join('\n')}\n`
    const rows: { name: string; renames: string; copy: boolean }[] = [
      { name: 'a moved file, diff.renames=false', renames: 'false', copy: false },
      { name: 'a moved file, diff.renames=copies', renames: 'copies', copy: false },
      { name: 'a copied file, diff.renames=copies', renames: 'copies', copy: true },
    ]
    it.each(rows)('$name', async ({ renames, copy }) => {
      const { repo } = targetRepository()
      pushToMain(repo, { 'src/old.ts': BODY }, 'add old')
      const subject = new Git(realExec, FAKE_GH)
      const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      await subject.prepareWorktree(repo, 'main', 'board/PAY-1-r1', worktree)
      git(['config', 'color.diff', 'always'], repo)
      git(['config', 'diff.renames', renames], repo)
      if (copy) writeFileSync(join(worktree, 'src/copy.ts'), BODY)
      else git(['mv', 'src/old.ts', 'src/moved.ts'], worktree)
      writeFileSync(join(worktree, copy ? 'src/old.ts' : 'src/retry.ts'), `${BODY}// edit\n`)
      git(['add', '-A'], worktree)
      git(['commit', '-q', '-m', 'change'], worktree)

      const diff = await subject.diff(worktree, 'main')
      const paths = await subject.diffPaths(worktree, 'main')

      expect(diff).not.toContain('\u001b')
      expect(diffSections(diff, paths)).toHaveLength(paths.length)
      if (copy) {
        expect(diff).toContain('diff --git a/src/copy.ts b/src/copy.ts\nnew file mode')
        expect(diff).not.toMatch(/copy (from|to)/)
        expect(paths.sort()).toEqual(['src/copy.ts', 'src/old.ts'])
      } else {
        expect(diff).toContain('rename from src/old.ts\nrename to src/moved.ts')
        expect(paths.sort()).toEqual(['src/moved.ts', 'src/retry.ts'])
        expect(diffSections(diff, paths).map((x) => x.path)).toContain('src/moved.ts')
      }
    })
  })

  describe('stale registrations and existing branches', () => {
    type Add = (subject: Git, repo: string, dir: string) => Promise<void>
    const rows: { name: string; add: Add }[] = [
      {
        name: 'prepareWorktree',
        add: (g, repo, dir) => g.prepareWorktree(repo, 'main', 'board/X-r1', dir),
      },
      {
        name: 'prepareDetachedWorktree',
        add: (g, repo, dir) => g.prepareDetachedWorktree(repo, 'main', dir),
      },
      {
        name: 'addWorktreeOnBranch',
        add: async (g, repo, dir) => {
          git(['branch', 'board/X-r1', 'main'], repo)
          await g.addWorktreeOnBranch(repo, 'board/X-r1', dir)
        },
      },
    ]
    it.each(rows)(
      '$name succeeds where a deleted worktree is still registered',
      async ({ add }) => {
        const { repo } = targetRepository()
        const subject = new Git(realExec, FAKE_GH)
        const dir = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
        git(['worktree', 'add', '--detach', dir, 'main'], repo)
        rmSync(dir, { recursive: true, force: true })

        await add(subject, repo, dir)

        expect(asGitWrites(git(['worktree', 'list', '--porcelain'], repo))).toContain(
          asGitWrites(realpathSync.native(dir)),
        )
        expect(existsSync(join(dir, 'src/retry.ts'))).toBe(true)
      },
    )

    it('answers whether a branch exists', async () => {
      const { repo } = targetRepository()
      const subject = new Git(realExec, FAKE_GH)
      git(['branch', 'board/X-r1', 'main'], repo)
      expect(await subject.branchExists(repo, 'board/X-r1')).toBe(true)
      expect(await subject.branchExists(repo, 'board/X-r2')).toBe(false)
    })
  })

  it('names the command and its output when git fails', async () => {
    const subject = new Git(realExec, FAKE_GH)
    const error = await subject
      .prepareWorktree('/does/not/exist', 'main', 'b', join(tmpdir(), 'never'))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GitError)
    expect((error as GitError).command).toBe('git -C /does/not/exist fetch origin main')
    expect((error as GitError).output).not.toBe('')
    expect((error as GitError).output).not.toMatch(/has no branch main/)
  })

  describe('origin without the base branch', () => {
    const emptyOrigin = (): { repo: string } => {
      const root = mkdtempSync(join(tmpdir(), 'empty-'))
      const remote = join(root, 'remote.git')
      const repo = join(root, 'repo')
      git(['init', '-q', '--bare', '-b', 'main', remote])
      git(['clone', '-q', remote, repo])
      return { repo }
    }
    const sentence = (repo: string) =>
      `origin of ${repo} has no branch main: a run starts from origin/main, so push a first commit to main on origin, then try again.`
    const calls: [string, (g: Git, repo: string, dir: string) => Promise<unknown>][] = [
      ['prepareWorktree', (g, repo, dir) => g.prepareWorktree(repo, 'main', 'b', dir)],
      ['prepareDetachedWorktree', (g, repo, dir) => g.prepareDetachedWorktree(repo, 'main', dir)],
      ['fetchBase', (g, repo) => g.fetchBase(repo, 'main')],
    ]

    it.each(calls)('%s tells the owner to push a first commit', async (_name, call) => {
      const { repo } = emptyOrigin()
      const dir = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      const error = await call(new Git(realExec, FAKE_GH), repo, dir).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitError)
      expect((error as GitError).command).toBe(`git -C ${repo} fetch origin main`)
      expect((error as GitError).output).toBe(sentence(repo))
    })

    it('prepares the worktree once a first commit is pushed', async () => {
      const { repo } = emptyOrigin()
      const subject = new Git(realExec, FAKE_GH)
      const dir = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      await expect(subject.prepareWorktree(repo, 'main', 'b', dir)).rejects.toBeInstanceOf(GitError)
      pushToMain(repo, { 'a.txt': 'a\n' }, 'first')
      await subject.prepareWorktree(repo, 'main', 'b', dir)
      expect(git(['rev-parse', 'HEAD'], dir).trim()).toBe(git(['rev-parse', 'HEAD'], repo).trim())
    })
  })

  describe('fileAtHead', () => {
    it('reads a committed file as stored, not the worktree copy, and gives null for a missing one', async () => {
      const { repo } = targetRepository()
      pushToMain(repo, { 'db/migrations/004_x.ts': 'export const x = 1\r\n' }, 'base files')
      const subject = new Git(realExec, FAKE_GH)
      const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      await subject.prepareWorktree(repo, 'main', 'board/PAY-1-r1', worktree)
      writeFileSync(join(worktree, 'db/migrations/004_x.ts'), 'changed\n')
      expect(await subject.fileAtHead(worktree, 'db/migrations/004_x.ts')).toBe(
        'export const x = 1\r\n',
      )
      expect(await subject.fileAtHead(worktree, 'db/migrations/009_none.ts')).toBeNull()
    })

    it('fails with a GitError when git cannot read HEAD, rather than calling the file missing', async () => {
      const subject = new Git(realExec, FAKE_GH)
      const error = await subject
        .fileAtHead(mkdtempSync(join(tmpdir(), 'not-a-repo-')), 'db/migrations/004_x.ts')
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitError)
    })
  })

  describe('changedPaths', () => {
    const fresh = async (base: Record<string, string>) => {
      const { repo } = targetRepository()
      pushToMain(repo, base, 'base files')
      const subject = new Git(realExec, FAKE_GH)
      const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      await subject.prepareWorktree(repo, 'main', 'board/PAY-1-r1', worktree)
      return { repo, subject, worktree }
    }
    const write = (dir: string, path: string, content: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), content)
    }

    it('lists the net committed paths and the uncommitted ones, unquoted, with the merge-base', async () => {
      const { subject, worktree } = await fresh({
        '.gitignore': 'e\n',
        a: '1\n',
        b: '1\n',
        c: '1\n',
        f: 'file f\n',
        h: '1\n',
        'docs/café.md': '1\n',
      })
      write(worktree, 'a', '2\n')
      write(worktree, 'docs/café.md', '2\n')
      git(['mv', 'f', 'g'], worktree)
      git(['rm', '-q', 'h'], worktree)
      git(['add', '-A'], worktree)
      git(['commit', '-q', '-m', 'work'], worktree)
      write(worktree, 'b', '2\n')
      git(['add', 'b'], worktree)
      write(worktree, 'c', '2\n')
      write(worktree, 'd', '1\n')
      write(worktree, QUOTED, '1\n')
      write(worktree, 'e', '1\n')

      const changed = await subject.changedPaths(worktree, 'main')

      expect(changed.mergeBase).toBe(git(['merge-base', 'HEAD', 'origin/main'], worktree).trim())
      expect(changed.mergeBase).toMatch(/^[0-9a-f]{40}$/)
      expect([...changed.committed].sort()).toEqual(['a', 'docs/café.md', 'f', 'g', 'h'])
      expect([...changed.uncommitted].sort()).toEqual(['b', 'c', 'd', QUOTED])
    })

    it('AC2: gives the same result from a subdirectory as from the root', async () => {
      const { subject, worktree } = await fresh({ 'sub/tracked.ts': '1\n', 'top.ts': '1\n' })
      write(worktree, 'sub/tracked.ts', '2\n')
      write(worktree, 'sub/new.ts', '1\n')
      write(worktree, 'top.txt', '1\n')

      const fromSub = await subject.changedPaths(join(worktree, 'sub'), 'main')

      expect(fromSub.uncommitted).toEqual(['sub/new.ts', 'sub/tracked.ts', 'top.txt'])
      expect(fromSub).toEqual(await subject.changedPaths(worktree, 'main'))
    })

    it('leaves out a path a later commit restores and a path only the base moved', async () => {
      const { repo, subject, worktree } = await fresh({ x: '1\n', y: '1\n' })
      write(worktree, 'x', '2\n')
      git(['commit', '-q', '-am', 'change x'], worktree)
      write(worktree, 'x', '1\n')
      git(['commit', '-q', '-am', 'restore x'], worktree)
      pushToMain(repo, { y: '2\n' }, 'base moves')
      git(['fetch', '-q', 'origin', 'main'], worktree)

      const changed = await subject.changedPaths(worktree, 'main')

      expect(changed.committed).toEqual([])
      expect(changed.uncommitted).toEqual([])
    })

    it('names the untracked paths apart from the staged and the changed ones', async () => {
      const { subject, worktree } = await fresh({ a: '1\n' })
      write(worktree, 'a', '2\n')
      write(worktree, 'staged', '1\n')
      git(['add', 'staged'], worktree)
      write(worktree, QUOTED, '1\n')

      const changed = await subject.changedPaths(worktree, 'main')

      expect(changed.untracked).toEqual([QUOTED])
    })

    it('lists every path a commit holds, unquoted, from a subdirectory too', async () => {
      const { subject, worktree } = await fresh({ 'sub/Held.ts': '1\n', 'docs/café.md': '1\n' })
      const commit = git(['rev-parse', 'HEAD'], worktree).trim()
      write(worktree, 'sub/later.ts', '1\n')
      git(['add', '-A'], worktree)
      git(['commit', '-q', '-m', 'later'], worktree)

      const paths = await subject.pathsAt(join(worktree, 'sub'), commit)

      expect([...paths].sort()).toEqual(['docs/café.md', 'src/retry.ts', 'sub/Held.ts'])
    })

    it('rejects with a GitError when origin/<base> does not exist', async () => {
      const { subject, worktree } = await fresh({ k: '1\n' })
      const error = await subject.changedPaths(worktree, 'nope').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitError)
    })
  })

  describe('rebasing a run onto the current base', () => {
    const subject = new Git(realExec, FAKE_GH)
    const branch = 'board/PAY-1-r1'
    const fresh = async () => {
      const { repo } = targetRepository()
      const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      await subject.prepareWorktree(repo, 'main', branch, worktree)
      return { repo, worktree }
    }
    const commit = (dir: string, file: string, content: string) => {
      writeFileSync(join(dir, file), content)
      git(['add', '-A'], dir)
      git(['commit', '-q', '-m', `edit ${file}`], dir)
    }

    it('AC10: a clean rebase moves the branch onto the new base', async () => {
      const { repo, worktree } = await fresh()
      commit(worktree, 'own.txt', 'mine\n')
      pushToMain(repo, { 'other.txt': 'theirs\n' }, 'base moves')
      await subject.fetchBase(repo, 'main')
      expect(await subject.baseIsAncestor(worktree, 'main')).toBe(false)
      const before = await subject.mergeBase(worktree, 'main')

      expect(await subject.rebase(worktree, 'main')).toEqual({ conflicts: [] })

      expect(await subject.baseIsAncestor(worktree, 'main')).toBe(true)
      expect(await subject.mergeBase(worktree, 'main')).toBe(
        await subject.revParse(worktree, 'origin/main'),
      )
      expect(await subject.mergeBase(worktree, 'main')).not.toBe(before)
      expect(await subject.newCommits(worktree, 'main')).toBe(1)
      expect(await subject.logRange(worktree, before, 'origin/main')).toEqual([
        { sha: expect.stringMatching(/^[0-9a-f]{7,}$/), subject: 'base moves' },
      ])
    })

    it('AC10: a conflicting rebase reports its paths and, once aborted, leaves HEAD where it was', async () => {
      const { repo, worktree } = await fresh()
      commit(worktree, 'src/retry.ts', 'mine\n')
      const head = await subject.head(worktree)
      pushToMain(repo, { 'src/retry.ts': 'theirs\n' }, 'base edits it')
      await subject.fetchBase(repo, 'main')

      const result = await subject.rebase(worktree, 'main')

      expect(result).toEqual({ conflicts: ['src/retry.ts'] })
      const found = await subject.rebaseInProgress(worktree, branch)
      expect(found).toEqual({ onto: await subject.revParse(worktree, 'origin/main') })
      expect(await subject.rebaseInProgress(worktree, 'board/OTHER-r1')).toBeNull()
      expect(await subject.unmergedPaths(worktree)).toEqual(['src/retry.ts'])

      await subject.rebaseAbort(worktree)

      expect(await subject.head(worktree)).toBe(head)
      expect(await subject.currentBranch(worktree)).toBe(branch)
      expect(await subject.rebaseInProgress(worktree, branch)).toBeNull()
    })

    it('reports no rebase in a worktree that has none, and throws a GitError for a bad base', async () => {
      const { worktree } = await fresh()
      expect(await subject.rebaseInProgress(worktree, branch)).toBeNull()
      await expect(subject.rebase(worktree, 'nope')).rejects.toBeInstanceOf(GitError)
      await expect(subject.baseIsAncestor(worktree, 'nope')).rejects.toBeInstanceOf(GitError)
    })
  })

  describe('refreshing a run to the current base', () => {
    const subject = new Git(realExec, FAKE_GH)
    const fresh = async () => {
      const { repo } = targetRepository()
      const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
      await subject.prepareWorktree(repo, 'main', 'board/PAY-1-r1', worktree)
      return { repo, worktree }
    }

    it('AC4: undoes a changed, a staged and an untracked path, so the fast-forward succeeds', async () => {
      const { repo, worktree } = await fresh()
      writeFileSync(join(worktree, 'src/retry.ts'), 'setup changed\n')
      writeFileSync(join(worktree, 'staged.txt'), 'setup staged\n')
      git(['add', 'staged.txt'], worktree)
      writeFileSync(join(worktree, 'lock.json'), 'setup untracked\n')
      const before = git(['rev-parse', 'HEAD'], worktree).trim()

      pushToMain(
        repo,
        { 'src/retry.ts': 'new\n', 'staged.txt': 'base staged\n', 'lock.json': 'base lock\n' },
        'base moves',
      )
      await subject.fetchBase(repo, 'main')
      await subject.undoUncommitted(worktree, 'main')
      expect(readFileSync(join(worktree, 'src/retry.ts'), 'utf8')).toBe(
        'export const delays = []\n',
      )
      expect(existsSync(join(worktree, 'staged.txt'))).toBe(false)
      expect(existsSync(join(worktree, 'lock.json'))).toBe(false)
      expect(git(['status', '--porcelain'], worktree)).toBe('')

      await subject.fastForward(worktree, 'main')
      const after = git(['rev-parse', 'HEAD'], worktree).trim()
      expect(after).toBe(git(['rev-parse', 'origin/main'], repo).trim())
      expect(await subject.commitCount(worktree, before, after)).toBe(1)
      expect(await subject.changedBetween(worktree, before, after)).toEqual([
        'lock.json',
        'src/retry.ts',
        'staged.txt',
      ])
    })

    it('AC1: undoes only the listed paths, all without a list, none with an empty list', async () => {
      const { worktree } = await fresh()
      const dirty = () => {
        writeFileSync(join(worktree, 'src/retry.ts'), 'changed\n')
        writeFileSync(join(worktree, 'staged.txt'), 'staged\n')
        git(['add', 'staged.txt'], worktree)
        writeFileSync(join(worktree, 'untracked.txt'), 'x\n')
        writeFileSync(join(worktree, 'fourth.txt'), 'x\n')
      }
      const present = () =>
        ['src/retry.ts', 'staged.txt', 'untracked.txt', 'fourth.txt'].map((p) =>
          existsSync(join(worktree, p)),
        )
      dirty()
      await subject.undoUncommitted(worktree, 'main', [])
      expect(readFileSync(join(worktree, 'src/retry.ts'), 'utf8')).toBe('changed\n')
      expect(present()).toEqual([true, true, true, true])
      await subject.undoUncommitted(worktree, 'main', [
        'src/retry.ts',
        'staged.txt',
        'untracked.txt',
      ])
      expect(readFileSync(join(worktree, 'src/retry.ts'), 'utf8')).toBe(
        'export const delays = []\n',
      )
      expect(present()).toEqual([true, false, false, true])
      expect(git(['status', '--porcelain'], worktree).trim()).toBe('?? fourth.txt')
      dirty()
      await subject.undoUncommitted(worktree, 'main')
      expect(git(['status', '--porcelain'], worktree)).toBe('')
    })

    it('AC5: deletes an untracked file a failed setup left, then fast-forwards over a file of that name', async () => {
      const { repo, worktree } = await fresh()
      writeFileSync(join(worktree, 'generated.txt'), 'half-made\n')
      pushToMain(repo, { 'generated.txt': 'from base\n' }, 'base adds it')
      await subject.fetchBase(repo, 'main')
      await expect(subject.fastForward(worktree, 'main')).rejects.toBeInstanceOf(GitError)
      await subject.undoUncommitted(worktree, 'main')
      await subject.fastForward(worktree, 'main')
      expect(readFileSync(join(worktree, 'generated.txt'), 'utf8')).toBe('from base\n')
    })

    it('takes thousands of paths and odd names through stdin, and leaves ignored files', async () => {
      const { worktree } = await fresh()
      writeFileSync(join(worktree, '.gitignore'), 'node_modules/\n')
      git(['add', '.gitignore'], worktree)
      git(['commit', '-q', '-m', 'ignore'], worktree)
      mkdirSync(join(worktree, 'node_modules'))
      writeFileSync(join(worktree, 'node_modules/keep.js'), 'x')
      mkdirSync(join(worktree, 'many'))
      for (let i = 0; i < 3000; i += 1)
        writeFileSync(join(worktree, 'many', `${'long-name-'.repeat(8)}${i}.txt`), 'x')
      writeFileSync(join(worktree, GLOB), 'x')
      writeFileSync(join(worktree, 'a file.txt'), 'x')
      await subject.undoUncommitted(worktree, 'main')
      expect(existsSync(join(worktree, 'many', `${'long-name-'.repeat(8)}0.txt`))).toBe(false)
      expect(existsSync(join(worktree, GLOB))).toBe(false)
      expect(existsSync(join(worktree, 'a file.txt'))).toBe(false)
      expect(existsSync(join(worktree, 'node_modules/keep.js'))).toBe(true)
    })

    const ignoredTree = async () => {
      const { worktree } = await fresh()
      writeFileSync(join(worktree, '.gitignore'), 'node_modules/\n.env\n')
      git(['add', '.gitignore'], worktree)
      git(['commit', '-q', '-m', 'ignore'], worktree)
      mkdirSync(join(worktree, 'node_modules'))
      writeFileSync(join(worktree, 'node_modules/keep.js'), 'x')
      writeFileSync(join(worktree, '.env'), 'SECRET=1\n')
      writeFileSync(join(worktree, 'plain.txt'), 'x')
      return worktree
    }

    it('AC4: lists an ignored directory as one entry and an ignored file, and nothing else', async () => {
      const worktree = await ignoredTree()
      expect((await subject.ignoredPaths(worktree)).sort()).toEqual(['.env', 'node_modules/'])
    })

    it('AC5: removes the listed ignored paths, never one outside the worktree', async () => {
      const worktree = await ignoredTree()
      const outside = join(mkdtempSync(join(tmpdir(), 'out-')), 'victim.txt')
      writeFileSync(outside, 'keep')
      await subject.removeIgnored(worktree, ['node_modules/', '../' + outside, outside])
      expect(existsSync(join(worktree, 'node_modules'))).toBe(false)
      expect(existsSync(join(worktree, '.env'))).toBe(true)
      expect(existsSync(join(worktree, 'plain.txt'))).toBe(true)
      expect(existsSync(outside)).toBe(true)
      await subject.removeIgnored(worktree, ['.env'])
      expect(existsSync(join(worktree, '.env'))).toBe(false)
      expect(await subject.ignoredPaths(worktree)).toEqual([])
    })

    it('AC6: a fast-forward fails when the branch holds a commit of its own', async () => {
      const { repo, worktree } = await fresh()
      writeFileSync(join(worktree, 'own.txt'), 'x')
      git(['add', '-A'], worktree)
      git(['commit', '-q', '-m', 'own'], worktree)
      pushToMain(repo, { 'other.txt': 'y' }, 'base moves')
      await subject.fetchBase(repo, 'main')
      await expect(subject.fastForward(worktree, 'main')).rejects.toMatchObject({
        command: 'git -C ' + worktree + ' merge --ff-only origin/main',
      })
    })
  })
})

describe('commands against origin, over real git', () => {
  let saved: NodeJS.ProcessEnv
  let root: string
  let globalConfig: string

  beforeEach(() => {
    saved = { ...process.env }
    root = mkdtempSync(join(tmpdir(), 'origin-'))
    globalConfig = join(root, 'gitconfig')
    writeFileSync(globalConfig, '')
    delete process.env.GIT_TERMINAL_PROMPT
    delete process.env.GCM_INTERACTIVE
    Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig })
  })
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })

  const setGlobal = (key: string, value: string) =>
    git(['config', '--file', globalConfig, key, value])
  const slashed = (path: string) => path.replaceAll('\\', '/')
  /** The subcommand and what follows it: the `-c` settings and `-C <dir>` taken off. */
  const subcommand = (args: string[]) => {
    let rest = args
    while (rest[0] === '-c' || rest[0] === '-C') rest = rest.slice(2)
    return rest
  }
  /** Runs git for real, but records and answers the commands that would reach origin. */
  const offline = (cwd?: string) => {
    const remote: string[][] = []
    const exec: Exec = async (cmd, args, options = {}) => {
      const [name, ...rest] = subcommand(args)
      if (
        name === 'clone' ||
        (['fetch', 'push', 'ls-remote'].includes(name ?? '') && rest.includes('origin'))
      ) {
        remote.push(args)
        return { code: 0, stdout: '', stderr: '' }
      }
      const where = options.cwd ?? cwd
      return realExec(cmd, args, { ...options, ...(where === undefined ? {} : { cwd: where }) })
    }
    return { remote, exec }
  }
  /** The account a recorded command names, by its subcommand. */
  const users = (remote: string[][]) =>
    remote.map((args) => [
      subcommand(args)[0],
      args.find((a) => a.startsWith('credential.https://github.com.username='))?.split('=')[1] ??
        null,
    ])

  it('AC1: never prompts, and leaves no askpass program to run', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { repo } = targetRepository()
      const { port } = server.address() as AddressInfo
      git(['remote', 'set-url', 'origin', `http://127.0.0.1:${port}/thing.git`], repo)
      const marker = slashed(join(root, 'marker'))
      const seen = slashed(join(root, 'seen'))
      const askpass = slashed(join(root, 'askpass.sh'))
      writeFileSync(askpass, `#!/bin/sh\necho asked >> "${marker}"\necho x\n`)
      chmodSync(askpass, 0o755)
      setGlobal('core.askPass', askpass)
      setGlobal(
        'credential.helper',
        `!f() { echo "$GIT_TERMINAL_PROMPT $GCM_INTERACTIVE" >> "${seen}"; }; f`,
      )
      Object.assign(process.env, {
        GIT_ASKPASS: askpass,
        SSH_ASKPASS: askpass,
        NO_PROXY: '127.0.0.1',
      })
      const subject = new Git(realExec, FAKE_GH)

      for (const step of [
        () => subject.fetchBranch(repo, 'main'),
        () => subject.freeBranchName(repo, 'main'),
        () => subject.push(repo, 'main'),
      ])
        await expect(step()).rejects.toBeInstanceOf(GitError)

      expect(existsSync(marker)).toBe(false)
      const lines = readFileSync(seen, 'utf8').trim().split('\n')
      expect(new Set(lines)).toEqual(new Set(['0 never']))
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  interface Row {
    name: string
    url?: string
    pushUrl?: string
    repoConfig?: [string, string]
    globalConfig?: [string, string]
    holds?: string[]
    /** The owners the lookup is asked for, and the account of the fetch, listing and push. */
    asked: string[]
    fetch: string | null
    push: string | null
  }
  const acme: Pick<Row, 'asked' | 'fetch' | 'push'> = {
    asked: ['acme', 'acme', 'acme'],
    fetch: 'acme',
    push: 'acme',
  }
  const untouched: Pick<Row, 'asked' | 'fetch' | 'push'> = { asked: [], fetch: null, push: null }
  const ROWS: Row[] = [
    { name: 'the owner’s account is held', ...acme },
    { name: 'none is held', holds: [], ...acme, fetch: null, push: null },
    {
      name: 'the repository names a user for github.com',
      repoConfig: ['credential.https://github.com.username', 'set'],
      ...untouched,
    },
    {
      name: 'the global config names a user for github.com',
      globalConfig: ['credential.https://github.com.username', 'set'],
      ...untouched,
    },
    {
      name: 'the repository names a user for every host',
      repoConfig: ['credential.username', 'set'],
      ...untouched,
    },
    {
      name: 'the global config names a user for every host',
      globalConfig: ['credential.username', 'set'],
      ...untouched,
    },
    { name: 'the URL names a user', url: 'https://other@github.com/acme/thing.git', ...untouched },
    { name: 'an SSH remote', url: 'git@github.com:acme/thing.git', ...untouched },
    { name: 'another host', url: 'https://example.com/acme/thing.git', ...untouched },
    {
      name: 'an insteadOf that leads to github.com',
      url: 'gh:acme/thing.git',
      repoConfig: ['url.https://github.com/.insteadOf', 'gh:'],
      ...acme,
    },
    {
      name: 'a push URL of another owner',
      pushUrl: 'https://github.com/other/thing.git',
      holds: ['acme', 'other'],
      asked: ['acme', 'acme', 'other'],
      fetch: 'acme',
      push: 'other',
    },
  ]

  it.each(ROWS)('AC4: $name', async (row) => {
    const { repo } = targetRepository()
    git(['remote', 'set-url', 'origin', row.url ?? 'https://github.com/acme/thing.git'], repo)
    if (row.pushUrl !== undefined) git(['remote', 'set-url', '--push', 'origin', row.pushUrl], repo)
    if (row.repoConfig !== undefined) git(['config', ...row.repoConfig], repo)
    if (row.globalConfig !== undefined) setGlobal(...row.globalConfig)
    const holds = row.holds ?? ['acme']
    const asked: string[] = []
    const { remote, exec } = offline()
    const subject = new Git(exec, FAKE_GH, undefined, undefined, {
      account: async (owner) => {
        asked.push(owner)
        return holds.includes(owner) ? 'pw' : null
      },
    })

    await subject.fetchBranch(repo, 'main')
    await subject.freeBranchName(repo, 'b')
    await subject.push(repo, 'main')

    expect(asked).toEqual(row.asked)
    expect(users(remote)).toEqual([
      ['fetch', row.fetch],
      ['ls-remote', row.fetch],
      ['push', row.push],
    ])
  })

  it('AC4: by default asks git under the owner’s name only', async () => {
    const { repo } = targetRepository()
    git(['remote', 'set-url', 'origin', 'https://github.com/acme/thing.git'], repo)
    const requests = slashed(join(root, 'requests'))
    // Holds a password for a request without a username only.
    setGlobal(
      'credential.helper',
      `!f() { test "$1" = get || return 0; in=$(cat); printf '%s\\n---\\n' "$in" >> "${requests}"; case "$in" in *username=*) ;; *) echo username=someone; echo password=other ;; esac; }; f`,
    )
    const { remote, exec } = offline()

    await new Git(exec, FAKE_GH).fetchBranch(repo, 'main')

    const asked = readFileSync(requests, 'utf8').split('---\n').filter(Boolean)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain('username=acme')
    expect(users(remote)).toEqual([['fetch', null]])
  })

  it.each([
    { name: 'a name set in the current directory’s repository', global: false, user: 'acme' },
    { name: 'a name set in the global config', global: true, user: null },
  ])('a clone not yet made: $name', async ({ global, user }) => {
    const { repo: here } = targetRepository()
    const key = 'credential.https://github.com.username'
    if (global) setGlobal(key, 'set')
    else git(['config', key, 'set'], here)
    const { remote, exec } = offline(here)
    const subject = new Git(exec, FAKE_GH, undefined, 'https://github.com', {
      account: async () => 'pw',
    })

    await subject.ensureClone({
      repo_path: join(root, 'kept'),
      repo_kept: true,
      github_repo: 'acme/thing',
    })

    expect(users(remote)).toEqual([['clone', user]])
  })
})

describe('a free name on origin for the run’s branch', () => {
  const DEFAULT = 'board/PAY-1-r1'
  const spied = () => {
    const calls: string[][] = []
    const exec: Exec = (cmd, args, options) => {
      calls.push([cmd, ...args])
      return realExec(cmd, args, options)
    }
    return { calls, subject: new Git(exec, FAKE_GH) }
  }
  const publish = (repo: string, names: string[]) => {
    for (const name of names) git(['push', '-q', 'origin', `HEAD:refs/heads/${name}`], repo)
  }
  const tip = (remote: string, name: string) =>
    git(['rev-parse', `refs/heads/${name}`], remote).trim()

  it.each([
    { name: 'origin holds none', there: [], free: DEFAULT },
    { name: 'origin holds the default', there: [DEFAULT], free: `${DEFAULT}-2` },
    {
      name: 'origin holds the default and -2',
      there: [DEFAULT, `${DEFAULT}-2`],
      free: `${DEFAULT}-3`,
    },
    {
      name: 'origin holds -3 and -20 but not the default’s -2',
      there: [DEFAULT, `${DEFAULT}-3`, `${DEFAULT}-20`],
      free: `${DEFAULT}-2`,
    },
    { name: 'a longer name is no match', there: [`${DEFAULT}0`, `${DEFAULT}-2x`], free: DEFAULT },
  ])('names the free branch: $name', async ({ there, free }) => {
    const { repo } = targetRepository()
    publish(repo, there)
    expect(await new Git(realExec, FAKE_GH).freeBranchName(repo, DEFAULT)).toBe(free)
  })

  it('fails with a GitError when the listing fails', async () => {
    const { repo } = targetRepository()
    git(['remote', 'set-url', 'origin', '/nonexistent/origin.git'], repo)
    await expect(new Git(realExec, FAKE_GH).freeBranchName(repo, DEFAULT)).rejects.toBeInstanceOf(
      GitError,
    )
  })

  const worktreeWithCommit = async (subject: Git, repo: string) => {
    const worktree = join(mkdtempSync(join(tmpdir(), 'wt-')), 'run')
    await subject.prepareWorktree(repo, 'main', DEFAULT, worktree)
    writeFileSync(join(worktree, 'src/retry.ts'), 'export const delays = [1]\n')
    git(['commit', '-q', '-am', 'work'], worktree)
    return worktree
  }

  it('leaves someone else’s branch alone and pushes the work to a free name', async () => {
    const { remote, repo } = targetRepository()
    // A merged pull request's rebased commit: on origin, not in the run's HEAD.
    git(['checkout', '-q', '-b', 'theirs'], repo)
    writeFileSync(join(repo, 'other.txt'), 'x\n')
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', 'rebased'], repo)
    git(['push', '-q', 'origin', `theirs:refs/heads/${DEFAULT}`], repo)
    git(['checkout', '-q', 'main'], repo)
    const before = tip(remote, DEFAULT)
    const { calls, subject } = spied()
    const worktree = await worktreeWithCommit(subject, repo)

    const resolved = await subject.resolveRemoteName(repo, worktree, DEFAULT, DEFAULT, 'main')
    expect(resolved).toEqual({ name: `${DEFAULT}-2`, changed: true })
    await subject.pushTo(worktree, DEFAULT, resolved.name)

    expect(tip(remote, DEFAULT)).toBe(before)
    expect(tip(remote, `${DEFAULT}-2`)).toBe(git(['rev-parse', 'HEAD'], worktree).trim())
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree).trim()).toBe(DEFAULT)
    const pushes = calls.filter((c) => c.includes('push'))
    expect(pushes.map((c) => c.slice(c.indexOf('push')).join(' '))).toEqual([
      `push -u origin ${DEFAULT}:${DEFAULT}-2`,
    ])
  })

  it('takes a branch whose tip is already in the base for someone else’s', async () => {
    const { remote, repo } = targetRepository()
    publish(repo, [DEFAULT])
    const { subject } = spied()
    const worktree = await worktreeWithCommit(subject, repo)
    const resolved = await subject.resolveRemoteName(repo, worktree, DEFAULT, DEFAULT, 'main')
    expect(resolved).toEqual({ name: `${DEFAULT}-2`, changed: true })
    expect(tip(remote, DEFAULT)).toBe(git(['rev-parse', 'origin/main'], worktree).trim())
  })

  it('pushes an earlier push of its own to the same name', async () => {
    const { remote, repo } = targetRepository()
    const { calls, subject } = spied()
    const worktree = await worktreeWithCommit(subject, repo)
    await subject.push(worktree, DEFAULT)
    calls.length = 0

    const resolved = await subject.resolveRemoteName(repo, worktree, DEFAULT, DEFAULT, 'main')
    expect(resolved).toEqual({ name: DEFAULT, changed: false })
    await subject.pushTo(worktree, DEFAULT, resolved.name)

    expect(tip(remote, DEFAULT)).toBe(git(['rev-parse', 'HEAD'], worktree).trim())
    const pushes = calls
      .filter((c) => c.includes('push'))
      .map((c) => c.slice(c.indexOf('push')).join(' '))
    expect(pushes).toEqual([`push -u origin ${DEFAULT}`])
  })

  it('keeps a saved name that origin lacks, and pushes local to remote with no force', async () => {
    const { remote, repo } = targetRepository()
    const { calls, subject } = spied()
    const worktree = await worktreeWithCommit(subject, repo)

    const resolved = await subject.resolveRemoteName(
      repo,
      worktree,
      DEFAULT,
      `${DEFAULT}-2`,
      'main',
    )
    expect(resolved).toEqual({ name: `${DEFAULT}-2`, changed: false })
    await subject.pushTo(worktree, DEFAULT, resolved.name)

    expect(tip(remote, `${DEFAULT}-2`)).toBe(git(['rev-parse', 'HEAD'], worktree).trim())
    const all = calls.map((c) => c.join(' '))
    for (const line of all)
      expect(line).not.toMatch(/--force|--delete| -f | -d |--force-with-lease| :refs| :board/)
    expect(all.filter((l) => l.includes(' push ')).map((l) => l.split(' push ')[1])).toEqual([
      `-u origin ${DEFAULT}:${DEFAULT}-2`,
    ])
  })

  it('fails with a GitError when the fetch of the remote name fails', async () => {
    const { repo } = targetRepository()
    const { subject } = spied()
    const worktree = await worktreeWithCommit(subject, repo)
    git(['remote', 'set-url', 'origin', '/nonexistent/origin.git'], repo)
    await expect(
      subject.resolveRemoteName(repo, worktree, DEFAULT, DEFAULT, 'main'),
    ).rejects.toBeInstanceOf(GitError)
  })
})
