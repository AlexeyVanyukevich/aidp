import { describe, expect, it } from 'vitest'
import {
  normalizeRepoPath,
  samePath,
  type PathRules,
} from '../../src/modules/projects/repo-path.js'

/**
 * A disk: each folder as the disk holds it, found whatever the case on a case-insensitive OS, and
 * the 8.3 short names Windows gives some of them.
 */
function disk(
  platform: NodeJS.Platform,
  folders: string[],
  files: string[] = [],
  shortNames: Record<string, string> = {},
): PathRules {
  const fold = (p: string) => (platform === 'linux' ? p : p.toLowerCase())
  const real = new Map(folders.map((folder) => [fold(folder), folder]))
  const plain = new Set(files.map(fold))
  const long = (p: string) => {
    for (const [short, full] of Object.entries(shortNames))
      if (fold(p).startsWith(fold(short))) return full + p.slice(short.length)
    return p
  }
  return {
    platform,
    stat: (p) => (real.has(fold(long(p))) ? 'directory' : plain.has(fold(p)) ? 'file' : null),
    realpath: (p) => {
      const found = real.get(fold(long(p)))
      if (found === undefined) throw new Error(`ENOENT: ${p}`)
      return found
    },
  }
}

const WINDOWS = disk(
  'win32',
  ['D:\\repos\\pay', 'C:\\Users\\alexeyvanyukevich\\pay'],
  ['D:\\repos\\notes.txt'],
  { 'C:\\Users\\ALEXEY~1': 'C:\\Users\\alexeyvanyukevich' },
)
const UBUNTU = disk('linux', ['/home/u/pay'], ['/home/u/notes.txt'])

interface Row {
  name: string
  rules: PathRules
  raw: string
  /** The canonical path stored, or the refusal's reason. */
  stores?: string
  refused?: 'not_absolute' | 'not_a_directory'
}
const ROWS: Row[] = [
  {
    name: 'Windows, as the disk holds it',
    rules: WINDOWS,
    raw: 'D:\\repos\\pay',
    stores: 'D:\\repos\\pay',
  },
  {
    name: 'Windows, lower drive, slashes, trailing one',
    rules: WINDOWS,
    raw: 'd:/repos/pay/',
    stores: 'D:\\repos\\pay',
  },
  {
    name: 'Windows, another case',
    rules: WINDOWS,
    raw: 'D:\\REPOS\\PAY',
    stores: 'D:\\repos\\pay',
  },
  {
    name: 'Windows, an 8.3 short name',
    rules: WINDOWS,
    raw: 'C:\\Users\\ALEXEY~1\\pay',
    stores: 'C:\\Users\\alexeyvanyukevich\\pay',
  },
  { name: 'Windows, relative', rules: WINDOWS, raw: 'repos\\pay', refused: 'not_absolute' },
  {
    name: 'Windows, rooted with no drive',
    rules: WINDOWS,
    raw: '\\repos\\pay',
    refused: 'not_absolute',
  },
  { name: 'Windows, drive-relative', rules: WINDOWS, raw: 'D:repos', refused: 'not_absolute' },
  { name: 'Windows, a POSIX path', rules: WINDOWS, raw: '/Users/me/pay', refused: 'not_absolute' },
  {
    name: 'Windows, a file',
    rules: WINDOWS,
    raw: 'D:\\repos\\notes.txt',
    refused: 'not_a_directory',
  },
  {
    name: 'Windows, nothing there',
    rules: WINDOWS,
    raw: 'D:\\repos\\gone',
    refused: 'not_a_directory',
  },
  { name: 'Ubuntu, a trailing slash', rules: UBUNTU, raw: '/home/u/pay/', stores: '/home/u/pay' },
  { name: 'Ubuntu, relative', rules: UBUNTU, raw: 'home/u/pay', refused: 'not_absolute' },
  { name: 'Ubuntu, a Windows path', rules: UBUNTU, raw: 'D:\\repos\\pay', refused: 'not_absolute' },
  { name: 'Ubuntu, a file', rules: UBUNTU, raw: '/home/u/notes.txt', refused: 'not_a_directory' },
  { name: 'Ubuntu, nothing there', rules: UBUNTU, raw: '/home/u/gone', refused: 'not_a_directory' },
]

describe('normalizeRepoPath', () => {
  it.each(ROWS)('AC5: $name', ({ rules, raw, stores, refused }) => {
    const result = normalizeRepoPath(raw, rules)
    if (refused === 'not_absolute') {
      expect(result).toEqual({ reason: 'not_absolute' })
      return
    }
    if (refused === 'not_a_directory') {
      expect(result).toMatchObject({ directory: false })
      return
    }
    expect(result).toEqual({ path: stores, directory: true })
  })

  // A path that is not there keeps its normalized text, for the taken check (AC19).
  it.each([
    { rules: WINDOWS, raw: 'd:/repos/gone/', text: 'd:\\repos\\gone' },
    { rules: UBUNTU, raw: '/home/u/gone/', text: '/home/u/gone' },
  ])('keeps the normalized text of a path that is not there: $raw', ({ rules, raw, text }) => {
    expect(normalizeRepoPath(raw, rules)).toEqual({ path: text, directory: false })
  })
})

describe('samePath', () => {
  it.each([
    { a: 'D:\\repos\\pay', b: 'd:\\Repos\\Pay', platform: 'win32' as const, same: true },
    { a: '/Users/u/pay', b: '/users/u/PAY', platform: 'darwin' as const, same: true },
    { a: '/repos/pay', b: '/repos/Pay', platform: 'linux' as const, same: false },
    { a: '/repos/pay', b: '/repos/pay', platform: 'linux' as const, same: true },
    { a: 'D:\\repos\\pay', b: 'D:\\repos\\payments', platform: 'win32' as const, same: false },
  ])('$a and $b on $platform: $same', ({ a, b, platform, same }) => {
    expect(samePath(a, b, platform)).toBe(same)
  })
})
