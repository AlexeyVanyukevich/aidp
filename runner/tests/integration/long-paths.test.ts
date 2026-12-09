import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { realExec } from '../../src/exec.js'
import { Git } from '../../src/git.js'
import { useTestGitIdentity } from './target-repo.js'

// Windows only: elsewhere no path limit exists to prove anything against.
describe.skipIf(process.platform !== 'win32')('git on Windows, past 260 characters', () => {
  const saved = { ...process.env }
  let root = ''
  // A file this deep passes 260 characters once it sits in a worktree under the board's home.
  const deep = join(
    ...Array.from({ length: 9 }, (_, i) => `segment-${i}-of-a-deep-tree`),
    'file.txt',
  )

  beforeAll(() => {
    useTestGitIdentity()
    root = mkdtempSync(join(tmpdir(), 'long-'))
    // Neither the machine's nor the owner's git config may turn long paths on: only the
    // environment the runner gives git can.
    const global = join(root, 'empty.gitconfig')
    writeFileSync(global, '')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = global
  })
  afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })

  it('AC15: adds a worktree, commits in it and removes it', async () => {
    const git = (args: string[], cwd?: string) =>
      execFileSync('git', ['-c', 'core.longpaths=true', ...args], { cwd, encoding: 'utf8' })
    const remote = join(root, 'remote.git')
    const repo = join(root, 'repo')
    git(['init', '-q', '--bare', '-b', 'main', remote])
    git(['clone', '-q', '-c', 'core.autocrlf=false', remote, repo])
    mkdirSync(join(repo, deep, '..'), { recursive: true })
    writeFileSync(join(repo, deep), 'one\n')
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', 'a deep file'], repo)
    git(['push', '-q', 'origin', 'main'], repo)

    const dir = join(root, 'home', 'worktrees', crypto.randomUUID())
    expect(join(dir, deep).length).toBeGreaterThan(260)
    const board = new Git(realExec, 'gh')
    await board.prepareWorktree(repo, 'main', 'board/LONG-1-r1', dir)
    expect(existsSync(join(dir, deep))).toBe(true)

    writeFileSync(join(dir, deep), 'two\n')
    expect((await realExec('git', ['-C', dir, 'add', '-A'])).code).toBe(0)
    const commit = await realExec('git', ['-C', dir, 'commit', '-q', '-m', 'change the deep file'])
    expect(commit).toMatchObject({ code: 0 })

    await board.removeWorktree(repo, dir)
    expect(existsSync(dir)).toBe(false)
  })
})
