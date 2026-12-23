import { describe, expect, it } from 'vitest'
import {
  formatViolations,
  gateBlockOutput,
  newlyChanged,
  violationsOf,
  type Changes,
  type Violation,
} from '../../src/files-gate.js'

const NOT_IN_PLAN = 'not in the plan'
const UNAPPROVED = 'a migration the owner has not approved'
const MIGRATION = 'server/src/db/migrations/004_x.ts'
const DIFFERS = 'a migration that differs from the one the owner approved'
const APPROVED = 'export const x = 1\n'
const approved = [{ path: MIGRATION, content: APPROVED }]

const changes = (over: Partial<Changes>): Changes => ({
  committed: [],
  uncommitted: [],
  excluded: [],
  allowed: ['src/retry.ts'],
  approvedMigrations: [],
  forkPoint: [],
  untracked: [],
  ...over,
})

interface Row {
  name: string
  input: Partial<Changes>
  expected: Violation[]
}

const ROWS: Row[] = [
  {
    name: 'a / entry covers the files under it',
    input: {
      committed: [
        'tests/ui/__screenshots__/webkit/a-kit-1.png',
        'tests/ui/weight.spec.ts',
        'tests/ui/other.spec.ts',
      ],
      allowed: ['tests/ui/__screenshots__/webkit/', 'tests/ui/weight.spec.ts'],
    },
    expected: [{ path: 'tests/ui/other.spec.ts', reason: NOT_IN_PLAN, committed: true }],
  },
  {
    name: 'an entry without / still matches exactly',
    input: { committed: ['src/a.tsx'], allowed: ['src/a.ts'] },
    expected: [{ path: 'src/a.tsx', reason: NOT_IN_PLAN, committed: true }],
  },
  {
    name: 'a migration under a covered directory',
    input: { committed: [MIGRATION], allowed: ['server/src/db/'] },
    expected: [{ path: MIGRATION, reason: UNAPPROVED, committed: true }],
  },
  {
    name: 'a secrets file under a covered directory',
    input: { uncommitted: ['config/' + '.env.local'], allowed: ['config/'] },
    expected: [{ path: 'config/' + '.env.local', reason: NOT_IN_PLAN, committed: false }],
  },
  { name: 'an allowed path', input: { committed: ['src/retry.ts'] }, expected: [] },
  {
    name: 'an allowed non-ASCII path',
    input: { committed: ['docs/café.md'], allowed: ['docs/café.md'] },
    expected: [],
  },
  {
    name: 'a committed path outside the plan',
    input: { committed: ['src/extra.ts'] },
    expected: [{ path: 'src/extra.ts', reason: NOT_IN_PLAN, committed: true }],
  },
  {
    name: 'an uncommitted path outside the plan',
    input: { uncommitted: ['notes.txt'] },
    expected: [{ path: 'notes.txt', reason: NOT_IN_PLAN, committed: false }],
  },
  {
    name: 'an excluded uncommitted path',
    input: { uncommitted: ['.setup-cache'], excluded: ['.setup-cache'] },
    expected: [],
  },
  {
    name: 'an excluded path that is also committed',
    input: { committed: ['package-lock.json'], excluded: ['package-lock.json'] },
    expected: [{ path: 'package-lock.json', reason: NOT_IN_PLAN, committed: true }],
  },
  {
    name: 'a path both committed and uncommitted, reported once',
    input: { committed: ['src/extra.ts'], uncommitted: ['src/extra.ts'] },
    expected: [{ path: 'src/extra.ts', reason: NOT_IN_PLAN, committed: true }],
  },
  {
    name: 'a migration the plan lists that the owner did not approve',
    input: { committed: [MIGRATION], allowed: [MIGRATION] },
    expected: [{ path: MIGRATION, reason: UNAPPROVED, committed: true }],
  },
  {
    name: 'an approved migration',
    input: {
      committed: [MIGRATION],
      allowed: [MIGRATION],
      approvedMigrations: approved,
      worktreeFiles: { [MIGRATION]: APPROVED },
      headFiles: { [MIGRATION]: 'export const x = 1\r\n\n' },
    },
    expected: [],
  },
  {
    name: 'a migration registry the plan lists',
    input: {
      uncommitted: ['server/src/db/migrations/index.ts'],
      allowed: ['server/src/db/migrations/index.ts'],
    },
    expected: [],
  },
  {
    name: 'an approved migration changed in the worktree and not committed',
    input: {
      uncommitted: [MIGRATION],
      approvedMigrations: approved,
      worktreeFiles: { [MIGRATION]: 'export const x = 2\n' },
    },
    expected: [{ path: MIGRATION, reason: DIFFERS, committed: false }],
  },
  {
    name: 'an approved migration that matches in the worktree and differs at HEAD',
    input: {
      committed: [MIGRATION],
      approvedMigrations: approved,
      worktreeFiles: { [MIGRATION]: APPROVED },
      headFiles: { [MIGRATION]: 'export const x = 2\n' },
    },
    expected: [{ path: MIGRATION, reason: DIFFERS, committed: true }],
  },
  {
    name: 'an approved migration missing at HEAD',
    input: {
      committed: [MIGRATION],
      approvedMigrations: approved,
      worktreeFiles: { [MIGRATION]: APPROVED },
      headFiles: { [MIGRATION]: null },
    },
    expected: [{ path: MIGRATION, reason: DIFFERS, committed: true }],
  },
  {
    name: 'an approved migration missing from the worktree',
    input: { uncommitted: [MIGRATION], approvedMigrations: approved, worktreeFiles: {} },
    expected: [{ path: MIGRATION, reason: DIFFERS, committed: false }],
  },
  {
    name: 'an uncommitted approved migration that matches, with no HEAD copy',
    input: {
      uncommitted: [MIGRATION],
      approvedMigrations: approved,
      worktreeFiles: { [MIGRATION]: APPROVED },
    },
    expected: [],
  },
  {
    name: 'a deleted path outside the plan',
    input: { committed: ['old.ts'] },
    expected: [{ path: 'old.ts', reason: NOT_IN_PLAN, committed: true }],
  },
]

describe('violationsOf, on Linux', () => {
  it.each(ROWS)('$name', ({ input, expected }) => {
    expect(violationsOf(changes(input), 'linux')).toEqual(expected)
  })

  // AC4 and AC5: what setup wrote is excluded; a commit of it still counts.
  it('lets setup output stay out of the way while the build commits only plan files', () => {
    expect(
      violationsOf(
        changes({
          committed: ['src/retry.ts'],
          uncommitted: ['package-lock.json', '.setup-cache'],
          excluded: ['package-lock.json', '.setup-cache'],
        }),
        'linux',
      ),
    ).toEqual([])
  })
})

// AC14: a migration in any case the OS ignores counts as one, as the guard counts it.
describe('violationsOf, by OS', () => {
  const RESPELT = 'db/Migrations/003_new.ts'
  it.each<{ platform: NodeJS.Platform; expected: Violation[] }>([
    { platform: 'win32', expected: [{ path: RESPELT, reason: UNAPPROVED, committed: true }] },
    { platform: 'darwin', expected: [{ path: RESPELT, reason: UNAPPROVED, committed: true }] },
    { platform: 'linux', expected: [] },
  ])('$platform: `db/Migrations/003_new.ts` unapproved', ({ platform, expected }) => {
    expect(violationsOf(changes({ committed: [RESPELT], allowed: [RESPELT] }), platform)).toEqual(
      expected,
    )
  })
})

describe('newlyChanged', () => {
  it('holds the paths in the after list and not in the before list', () => {
    expect(newlyChanged(['a', 'b'], ['b', 'c', 'd'])).toEqual(['c', 'd'])
  })
})

describe('formatViolations', () => {
  const HASH = 'a'.repeat(40)
  const text = formatViolations(
    [
      { path: 'src/extra.ts', reason: NOT_IN_PLAN, committed: true },
      { path: 'notes.txt', reason: NOT_IN_PLAN, committed: false },
    ],
    HASH,
  )

  it('lists the paths sorted, each with its reason and whether it is committed', () => {
    expect(text.indexOf('notes.txt')).toBeLessThan(text.indexOf('src/extra.ts'))
    expect(text).toContain('`notes.txt` – not in the plan (uncommitted)')
    expect(text).toContain('`src/extra.ts` – not in the plan (committed)')
  })

  it('gives the commands with the full hash and no placeholder', () => {
    expect(text).toContain(`git checkout ${HASH} -- src/extra.ts`)
    expect(text).toContain('git rm src/extra.ts')
    expect(text).toContain('out_of_plan')
    expect(text).toContain('migration')
    expect(text).toContain('delete')
    expect(text).not.toMatch(/<merge-base>|<hash>|<path>/)
  })

  it('quotes a path a shell would split', () => {
    const quoted = formatViolations(
      [{ path: 'notes/ünï "q".txt', reason: NOT_IN_PLAN, committed: true }],
      HASH,
    )
    expect(quoted).toContain(`git checkout ${HASH} -- 'notes/ünï "q".txt'`)
  })
})

describe('formatViolations for a migration that differs', () => {
  const text = formatViolations(
    [{ path: MIGRATION, reason: DIFFERS, committed: true }],
    'a'.repeat(40),
  )
  it('says how to clear it and where the approved version is', () => {
    expect(text).toContain(`\`${MIGRATION}\` – ${DIFFERS} (committed)`)
    expect(text).toContain('write the approved content again with one Write')
    expect(text).toContain('kind `migration` and the whole new file')
    expect(text).toContain('<approved_migration>')
    expect(text).toContain("the guard's refusal")
  })
  it('holds no line of the approved content and does not send it back to the fork point', () => {
    expect(text).not.toContain(APPROVED.trim())
    expect(text).not.toContain('git checkout')
  })
  it('does not tell the builder to end its turn, since a Write clears it', () => {
    expect(text).not.toContain('end your turn')
  })
})

const RESPELT_REASON = 'named in another case than the plan'
const respelt = (path: string, planned: string, committed: boolean, tracked = true): Violation => ({
  path,
  reason: RESPELT_REASON,
  committed,
  planned,
  tracked,
})

// R1, R3, R4, R7, R8: a changed path named in another case than the plan spells it.
describe('violationsOf, a path in another case', () => {
  interface Case {
    name: string
    input: Partial<Changes>
    expected: Violation[]
  }
  const CASES: Case[] = [
    {
      name: 'a committed new file',
      input: { committed: ['src/Retry.ts'], forkPoint: ['src/a.ts'] },
      expected: [respelt('src/Retry.ts', 'src/retry.ts', true)],
    },
    {
      name: 'an untracked new file',
      input: {
        uncommitted: ['src/Retry.ts'],
        untracked: ['src/Retry.ts'],
        forkPoint: ['src/a.ts'],
      },
      expected: [respelt('src/Retry.ts', 'src/retry.ts', false, false)],
    },
    {
      name: 'a staged new file',
      input: { uncommitted: ['src/Retry.ts'], forkPoint: ['src/a.ts'] },
      expected: [respelt('src/Retry.ts', 'src/retry.ts', false)],
    },
    {
      name: 'the folder of a / entry',
      input: { committed: ['src/New/b.ts'], allowed: ['src/new/'], forkPoint: ['src/a.ts'] },
      expected: [respelt('src/New/b.ts', 'src/new/b.ts', true)],
    },
    {
      name: 'a file the fork point holds in the path’s case',
      input: {
        committed: ['src/retry.ts'],
        allowed: ['src/Retry.ts'],
        forkPoint: ['src/retry.ts'],
      },
      expected: [],
    },
    {
      name: 'a folder the fork point holds in the path’s case',
      input: { committed: ['src/new.ts'], allowed: ['Src/new.ts'], forkPoint: ['src/a.ts'] },
      expected: [],
    },
    {
      name: 'a folder two entries spell two ways',
      input: {
        committed: ['src/newdir/a.ts', 'src/newdir/b.ts'],
        allowed: ['src/newdir/a.ts', 'src/NewDir/b.ts'],
      },
      expected: [],
    },
    {
      name: 'a case-only rename from the fork point to the plan’s spelling',
      input: { committed: ['src/Retry.ts', 'src/retry.ts'], forkPoint: ['src/Retry.ts'] },
      expected: [],
    },
    {
      name: 'an unapproved migration',
      input: { committed: ['db/migrations/004_X.ts'], allowed: ['db/migrations/004_x.ts'] },
      expected: [{ path: 'db/migrations/004_X.ts', reason: UNAPPROVED, committed: true }],
    },
    // The guard saw this folder as already there; the fork point does not hold it.
    {
      name: 'a folder a command made in another case',
      input: {
        uncommitted: ['src/New/retry.ts'],
        untracked: ['src/New/retry.ts'],
        allowed: ['src/new/retry.ts'],
        forkPoint: ['src/a.ts'],
      },
      expected: [respelt('src/New/retry.ts', 'src/new/retry.ts', false, false)],
    },
  ]
  describe.each<NodeJS.Platform>(['win32', 'darwin'])('%s', (platform) => {
    it.each(CASES)('$name', ({ input, expected }) => {
      expect(violationsOf(changes(input), platform)).toEqual(expected)
    })
    it.each(['config/.ENV.local', 'config/.Env', 'config/.ENV.EXAMPLE'])(
      'covers no `%s` by a / entry',
      (path) => {
        const input = changes({ committed: [path], allowed: ['config/'] })
        expect(violationsOf(input, platform)).toEqual([
          { path, reason: NOT_IN_PLAN, committed: true },
        ])
      },
    )
  })

  it.each(['src/Retry.ts', 'src/New/b.ts'])('on Linux, `%s` is not in the plan', (path) => {
    const input = changes({
      committed: [path],
      allowed: ['src/retry.ts', 'src/new/'],
      forkPoint: ['src/a.ts'],
    })
    expect(violationsOf(input, 'linux')).toEqual([{ path, reason: NOT_IN_PLAN, committed: true }])
  })

  it('on Linux, a / entry still covers a dotenv name in another case', () => {
    const input = changes({ committed: ['config/.ENV.local'], allowed: ['config/'] })
    expect(violationsOf(input, 'linux')).toEqual([])
  })
})

// R5
describe('the report of a path in another case', () => {
  const HASH = 'a'.repeat(40)
  const found: Violation[] = [
    respelt('src/Retry.ts', 'src/retry.ts', false, false),
    respelt('lib/Done.ts', 'lib/done.ts', true),
    { path: 'src/extra.ts', reason: NOT_IN_PLAN, committed: true },
    { path: 'notes.txt', reason: NOT_IN_PLAN, committed: false },
  ]
  const text = formatViolations(found, HASH)
  const only = formatViolations([respelt('lib/Done.ts', 'lib/done.ts', true)], HASH)

  it('gives each changed path its planned spelling and says to rename it', () => {
    expect(text).toContain('`src/Retry.ts` → `src/retry.ts`')
    expect(text).toContain('`lib/Done.ts` → `lib/done.ts`')
    expect(text).toContain('Rename')
    expect(text).toContain('commit the rename of `lib/Done.ts`')
  })

  it('renames through a temporary name in one line, with git only for a tracked path', () => {
    expect(text).toContain(
      '`git mv lib/Done.ts lib/rename-Done.ts && git mv lib/rename-Done.ts lib/done.ts`',
    )
    expect(text).toContain(
      '`mv src/Retry.ts src/rename-Retry.ts && mv src/rename-Retry.ts src/retry.ts`',
    )
  })

  it('renames each folder once, top down', () => {
    const lines = formatViolations(
      [respelt('A/B/c.ts', 'a/b/c.ts', false, false), respelt('A/d.ts', 'a/d.ts', false, true)],
      HASH,
    )
      .split('\n')
      .filter((line) => line.includes('mv '))
    expect(lines).toEqual([
      '- `git mv A rename-A && git mv rename-A a`',
      '- `mv a/B a/rename-B && mv a/rename-B a/b`',
    ])
  })

  it('gives no undo, delete or ask text for it', () => {
    expect(only).not.toMatch(/git checkout|git rm|delete|request_approval|Undo/)
  })

  it('keeps the other violations’ undo text', () => {
    expect(text).toContain(`git checkout ${HASH} -- src/extra.ts`)
    expect(text).not.toContain(`git checkout ${HASH} -- lib/Done.ts`)
    expect(text).not.toContain('git rm lib/Done.ts')
    expect(text).toContain('An uncommitted path: delete the file')
    expect(text).toContain('out_of_plan')
  })

  it('lists the planned spelling in the block output and names renaming', () => {
    const output = gateBlockOutput(found, 3, false)
    expect(output).toContain(
      'src/Retry.ts – named in another case than the plan, rename to src/retry.ts (uncommitted)',
    )
    expect(output).toContain('rename to lib/done.ts (committed)')
    expect(output).toContain('Rename each path named in another case')
    expect(output).toContain('Allow files')
    expect(gateBlockOutput(found.slice(0, 2), 3, false)).not.toMatch(/Allow files|delete/)
  })
})
