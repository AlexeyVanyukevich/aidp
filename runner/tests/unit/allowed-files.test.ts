import { describe, expect, it } from 'vitest'
import { judgeAllowed, type Judgement } from '../../src/allowed-files.js'

interface Row {
  name: string
  allowed: string[]
  path: string
  expected: boolean
}

const SHOTS = 'tests/ui/__screenshots__/webkit/'

const ROWS: Row[] = [
  { name: 'an exact entry', allowed: ['src/a.ts'], path: 'src/a.ts', expected: true },
  {
    name: 'a path under an exact entry',
    allowed: ['src/a.ts'],
    path: 'src/a.ts/x',
    expected: false,
  },
  {
    name: 'a longer name than an exact entry',
    allowed: ['src/a.ts'],
    path: 'src/a.tsx',
    expected: false,
  },
  { name: 'a file under a / entry', allowed: [SHOTS], path: `${SHOTS}a-kit-1.png`, expected: true },
  {
    name: 'a nested file under a / entry',
    allowed: [SHOTS],
    path: `${SHOTS}n/b.png`,
    expected: true,
  },
  {
    name: 'a sibling directory with the same start',
    allowed: [SHOTS],
    path: 'tests/ui/__screenshots__/webkit-old/c.png',
    expected: false,
  },
  {
    name: 'a dotenv file under a / entry',
    allowed: ['config/'],
    path: 'config/.env.local',
    expected: false,
  },
  {
    name: 'a plain dotenv under a / entry',
    allowed: ['config/'],
    path: 'config/.env',
    expected: false,
  },
  {
    name: 'a name only starting like dotenv',
    allowed: ['config/'],
    path: 'config/.envrc',
    expected: true,
  },
  {
    name: 'a dotenv file named exactly',
    allowed: ['config/.env'],
    path: 'config/.env',
    expected: true,
  },
  {
    name: 'the template named exactly',
    allowed: ['.env.example'],
    path: '.env.example',
    expected: true,
  },
  {
    name: 'the template under a / entry',
    allowed: ['config/'],
    path: 'config/.env.example',
    expected: false,
  },
  { name: 'no entries', allowed: [], path: 'a.ts', expected: false },
]

describe('judgeAllowed, an exact and a / entry', () => {
  it.each(ROWS)('$name', (row) => {
    const judged = judgeAllowed(row.path, row.allowed, 'linux', () => null)
    expect(judged.kind === 'allowed').toBe(row.expected)
  })
})

interface Judged {
  name: string
  platform: NodeJS.Platform
  allowed: string[]
  path: string
  /** Path prefixes that are already there, in their own case. */
  there?: string[]
  expected: Judgement
}

const ALLOWED: Judgement = { kind: 'allowed' }
const NONE: Judgement = { kind: 'none' }
const as = (planned: string): Judgement => ({ kind: 'respell', planned })

const JUDGED: Judged[] = (['win32', 'darwin'] as const).flatMap((platform): Judged[] => [
  { name: 'an exact match', platform, allowed: ['src/a.ts'], path: 'src/a.ts', expected: ALLOWED },
  {
    name: 'another case of a file that is not there',
    platform,
    allowed: ['src/retry.ts'],
    path: 'src/Retry.ts',
    there: ['src'],
    expected: as('src/retry.ts'),
  },
  {
    name: 'another case of a file that is there in that case',
    platform,
    allowed: ['src/Retry.ts'],
    path: 'src/retry.ts',
    there: ['src', 'src/retry.ts'],
    expected: ALLOWED,
  },
  {
    name: 'a folder that is there, and a file in the wrong case',
    platform,
    allowed: ['Src/new.ts'],
    path: 'src/New.ts',
    there: ['src'],
    expected: as('src/new.ts'),
  },
  {
    name: 'the case below a / entry, kept',
    platform,
    allowed: ['src/new/'],
    path: 'src/New/Other.ts',
    there: ['src'],
    expected: as('src/new/Other.ts'),
  },
  {
    name: 'a / entry whose folder is there in the path’s case',
    platform,
    allowed: ['src/new/'],
    path: 'src/New/a.ts',
    there: ['src', 'src/New'],
    expected: ALLOWED,
  },
  {
    name: 'a folder held in a third case',
    platform,
    allowed: ['src/x.ts'],
    path: 'Src/x.ts',
    there: ['SRC'],
    expected: as('SRC/x.ts'),
  },
  {
    name: 'a second entry that accepts the path',
    platform,
    allowed: ['src/A.ts', 'src/a.ts'],
    path: 'src/a.ts',
    expected: ALLOWED,
  },
  {
    name: 'the template in another case',
    platform,
    allowed: ['.env.example'],
    path: '.ENV.EXAMPLE',
    expected: as('.env.example'),
  },
  {
    name: 'a secrets file in another case under a / entry',
    platform,
    allowed: ['config/'],
    path: 'config/.ENV.local',
    expected: NONE,
  },
  {
    name: 'the template in another case under a / entry',
    platform,
    allowed: ['config/'],
    path: 'config/.Env.Example',
    expected: NONE,
  },
  { name: 'another name', platform, allowed: ['src/a.ts'], path: 'src/b.ts', expected: NONE },
])

const ON_LINUX: Judged[] = [
  {
    name: 'another case is another file',
    platform: 'linux',
    allowed: ['src/retry.ts'],
    path: 'src/Retry.ts',
    expected: NONE,
  },
  {
    name: 'a / entry in another case',
    platform: 'linux',
    allowed: ['src/new/'],
    path: 'src/New/a.ts',
    expected: NONE,
  },
  {
    name: 'another case of a dotenv name under a / entry',
    platform: 'linux',
    allowed: ['config/'],
    path: 'config/.ENV.local',
    expected: ALLOWED,
  },
]

describe('judgeAllowed, by OS', () => {
  it.each([...JUDGED, ...ON_LINUX])('$platform: $name', (row) => {
    const held = (prefix: string): string | null => {
      const found =
        row.there?.find((p) => p === prefix) ??
        row.there?.find((p) => p.toLowerCase() === prefix.toLowerCase())
      return found === undefined ? null : (found.split('/').at(-1) ?? null)
    }
    expect(judgeAllowed(row.path, row.allowed, row.platform, held)).toEqual(row.expected)
  })
})
