import { describe, expect, it } from 'vitest'
import {
  allowPathReason,
  type AllowPathReason,
} from '../../src/modules/approvals/allow-path-rules.js'

interface Row {
  name: string
  path: string
  /** Directories the run's worktree holds, when the check reads it. */
  directories?: string[]
  reason: AllowPathReason | null
}

const ROWS: Row[] = [
  { name: 'blank', path: '   ', reason: 'blank' },
  { name: 'empty', path: '', reason: 'blank' },
  { name: 'the root, which is also absolute', path: '/', reason: 'worktree_root' },
  { name: 'the dot', path: '.', reason: 'worktree_root' },
  { name: 'dot slash', path: './', reason: 'worktree_root' },
  { name: 'an absolute path', path: '/etc/passwd', reason: 'absolute' },
  { name: 'a parent segment', path: '../x', reason: 'outside' },
  { name: 'a parent segment inside', path: 'a/../../x', reason: 'outside' },
  {
    name: 'an existing directory without a slash',
    path: 'tests/ui',
    directories: ['tests/ui'],
    reason: 'directory_without_slash',
  },
  { name: 'a directory with a slash', path: 'tests/ui/', directories: ['tests/ui'], reason: null },
  { name: 'a directory, with no worktree to read', path: 'tests/ui', reason: null },
  { name: 'a secrets file', path: '.env.local', reason: 'env_file' },
  { name: 'a nested secrets file', path: 'app/.env', reason: 'env_file' },
  { name: 'a plain secrets file', path: '.env', reason: 'env_file' },
  { name: 'a backup of the template', path: '.env.example.bak', reason: 'env_file' },
  { name: 'the template', path: '.env.example', reason: null },
  { name: 'a nested template', path: 'config/.env.example', reason: null },
  { name: 'a migration', path: 'server/src/db/migrations/020_x.ts', reason: 'migration' },
  { name: 'a migrations registry', path: 'server/src/db/migrations/index.ts', reason: null },
  { name: 'an ordinary file', path: 'tests/ui/global-setup.ts', reason: null },
]

describe('allowPathReason', () => {
  it.each(ROWS)('$name', ({ path, directories, reason }) => {
    const isDirectory =
      directories === undefined ? undefined : (p: string) => directories.includes(p)
    expect(allowPathReason(path, isDirectory)).toBe(reason)
  })
})
