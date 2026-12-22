import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BASE_RESTORE_COMMAND } from '../../src/phases/agents.js'

const dirs: string[] = []

const run = (cwd: string, args: string[]): string => {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' })
  } catch {
    return ''
  }
}

const restoreArgs = (paths: string[]): string[] =>
  BASE_RESTORE_COMMAND.replace(/^git /, '')
    .split(' ')
    .flatMap((a) => (a === '<file>' ? paths : [a]))

/** A repository whose base commit holds a.py, dir/b.py and keep.py, and whose next commit deletes a.py and dir. */
function setup(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), 'base-restore-'))
  dirs.push(root)
  const g = (...a: string[]) => run(root, a)
  g('init', '-q', '-b', 'main')
  g('config', 'user.name', 't')
  g('config', 'user.email', 't@t')
  g('config', 'core.autocrlf', 'false')
  mkdirSync(join(root, 'dir'))
  writeFileSync(join(root, 'a.py'), 'a\n')
  writeFileSync(join(root, 'dir', 'b.py'), 'b\n')
  writeFileSync(join(root, 'keep.py'), 'keep\n')
  writeFileSync(join(root, 'other.py'), 'other\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD').trim()
  g('rm', '-rq', 'a.py', 'dir')
  g('commit', '-qm', 'delete')
  return { root, base }
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const OLD_DEFECTS: { name: string; path: string; status: string[] }[] = [
  { name: 'the file form', path: 'a.py', status: ['A  a.py'] },
  { name: 'the directory form', path: 'dir', status: ['A  dir/b.py'] },
]

describe('the defect: git checkout HEAD leaves a path HEAD lacks', () => {
  it.each(OLD_DEFECTS)('$name still shows the path staged', ({ path, status }) => {
    const { root, base } = setup()
    run(root, ['checkout', base, '--', 'a.py', 'dir'])
    run(root, ['checkout', 'HEAD', '--', path])
    const out = run(root, ['status', '--short']).split('\n')
    for (const line of status) expect(out).toContain(line)
  })
})

const DELETED: { name: string; paths: string[]; absent: string[] }[] = [
  { name: 'a deleted file', paths: ['a.py'], absent: ['a.py'] },
  { name: 'a deleted directory', paths: ['dir'], absent: ['dir/b.py'] },
  { name: 'both', paths: ['a.py', 'dir'], absent: ['a.py', 'dir/b.py'] },
]

describe('the restore command on a path the branch deleted', () => {
  it.each(DELETED)('$name leaves the path absent and the status empty', ({ paths, absent }) => {
    const { root, base } = setup()
    run(root, ['checkout', base, '--', ...paths])
    run(root, restoreArgs(paths))
    expect(run(root, ['status', '--short'])).toBe('')
    for (const p of absent) expect(existsSync(join(root, p))).toBe(false)
  })
})

const TRACKED: { name: string; act: (root: string) => void }[] = [
  { name: 'a file removed with git rm', act: (r) => run(r, ['rm', '-q', 'keep.py']) },
  { name: 'a file edited in place', act: (r) => writeFileSync(join(r, 'keep.py'), 'changed\n') },
  {
    name: 'a file edited and staged',
    act: (r) => {
      writeFileSync(join(r, 'keep.py'), 'changed\n')
      run(r, ['add', 'keep.py'])
    },
  },
]

describe('the restore command on a path HEAD tracks', () => {
  it.each(TRACKED)('$name comes back as HEAD holds it', ({ act }) => {
    const { root } = setup()
    act(root)
    run(root, restoreArgs(['keep.py']))
    expect(readFileSync(join(root, 'keep.py'), 'utf8')).toBe('keep\n')
    expect(run(root, ['status', '--short'])).toBe('')
  })
})
