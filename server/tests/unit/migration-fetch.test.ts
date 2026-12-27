import { describe, expect, it } from 'vitest'
import {
  fetchMigrationBase,
  readMigrationSiblings,
  type GitRun,
} from '../../src/modules/projects/migration-siblings.js'

const WHERE = { repoPath: '/clone', baseBranch: 'main' }

/** An injected git: the fetch fails when told to, and the kept ref resolves once one succeeded. */
function fakeGit(fetches: ('ok' | 'fails')[]) {
  const calls: { args: string[]; timeout: number | undefined }[] = []
  let kept = false
  const git: GitRun = async (_cwd, args, timeout) => {
    calls.push({ args, timeout })
    if (args[0] === 'fetch') {
      if (fetches.shift() === 'fails') throw new Error('unreachable')
      kept = true
    }
    if (args[0] === 'rev-parse' && !kept) throw new Error('no such ref')
    return ''
  }
  return { git, calls }
}

async function listed(ref: string, git: GitRun, calls: { args: string[] }[]) {
  await readMigrationSiblings({ ...WHERE, worktreePath: null, ref }, 'db/003_c.sql', git)
  return calls.filter((call) => call.args[0] === 'ls-tree').at(-1)?.args[1]
}

describe('the hosted migration fetch (AC45)', () => {
  it('fetches into a ref of its own, and keeps checking it when a later fetch fails', async () => {
    const { git, calls } = fakeGit(['ok', 'fails'])
    const warned: string[] = []
    const log = { warn: (_obj: object, message: string) => void warned.push(message) }

    const first = await fetchMigrationBase(WHERE, log, git)
    const fetch = calls[0]!
    expect(fetch.args).toContain('--refmap=')
    expect(fetch.args.at(-1)).toBe('+refs/heads/main:refs/aidp/migration-base/main')
    expect(fetch.timeout).toBe(20_000)
    expect(await listed(first, git, calls)).toBe('refs/aidp/migration-base/main:db')
    expect(warned).toEqual([])

    const later = await fetchMigrationBase(WHERE, log, git)
    expect(warned).toHaveLength(1)
    expect(await listed(later, git, calls)).toBe('refs/aidp/migration-base/main:db')
  })

  it('checks origin/<base> when no fetch has succeeded yet', async () => {
    const { git, calls } = fakeGit(['fails'])
    const warned: string[] = []
    const ref = await fetchMigrationBase(
      WHERE,
      { warn: (_obj, message) => void warned.push(message) },
      git,
    )
    expect(warned).toHaveLength(1)
    expect(await listed(ref, git, calls)).toBe('origin/main:db')
  })
})
