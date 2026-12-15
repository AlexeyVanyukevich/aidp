import { describe, expect, it } from 'vitest'
import { isAllowed } from '../../src/allowed-files.js'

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

describe('isAllowed', () => {
  it.each(ROWS)('$name', (row) => {
    expect(isAllowed(row.path, row.allowed)).toBe(row.expected)
  })
})
