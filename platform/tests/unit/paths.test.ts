import { describe, expect, it } from 'vitest'
import {
  absolutePath,
  canonicalPath,
  foldsCase,
  fromGitBash,
  isInside,
  relativeInside,
  samePath,
} from '../../src/index.js'

/**
 * A disk: the folders that exist, as the disk holds them, found whatever the case on a
 * case-insensitive OS, with Windows' 8.3 short names mapped to their long ones.
 */
function disk(platform: NodeJS.Platform, folders: string[], short: Record<string, string> = {}) {
  const fold = (p: string) => (foldsCase(platform) ? p.toLowerCase() : p)
  const held = new Map(folders.map((f) => [fold(f), f]))
  return (path: string): string => {
    let long = path
    for (const [s, l] of Object.entries(short))
      if (fold(long).startsWith(fold(s))) long = l + long.slice(s.length)
    const found = held.get(fold(long))
    if (found === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return found
  }
}

describe('foldsCase', () => {
  it.each([
    ['win32', true],
    ['darwin', true],
    ['linux', false],
  ] as const)('%s: %s', (platform, folds) => {
    expect(foldsCase(platform)).toBe(folds)
  })
})

describe('fromGitBash and absolutePath', () => {
  it.each([
    { platform: 'win32', raw: '/d/repos/pay', cwd: 'C:\\wt', is: 'D:\\repos\\pay' },
    { platform: 'win32', raw: '/d', cwd: 'C:\\wt', is: 'D:\\' },
    { platform: 'win32', raw: 'd:/Repos/pay/', cwd: 'C:\\wt', is: 'd:\\Repos\\pay' },
    { platform: 'win32', raw: 'src\\a.ts', cwd: 'C:\\wt', is: 'C:\\wt\\src\\a.ts' },
    { platform: 'win32', raw: '\\elsewhere\\a.ts', cwd: 'C:\\wt', is: 'C:\\elsewhere\\a.ts' },
    { platform: 'win32', raw: '/usr/bin/x', cwd: 'C:\\wt', is: 'C:\\usr\\bin\\x' },
    { platform: 'linux', raw: '/d/repos/pay', cwd: '/wt', is: '/d/repos/pay' },
    { platform: 'linux', raw: 'src/a.ts', cwd: '/wt', is: '/wt/src/a.ts' },
    { platform: 'darwin', raw: '/Users/u/pay/', cwd: '/wt', is: '/Users/u/pay' },
  ] as const)('$platform: $raw from $cwd is $is', ({ platform, raw, cwd, is }) => {
    expect(absolutePath(raw, cwd, platform)).toBe(is)
  })

  it('translates only on Windows', () => {
    expect(fromGitBash('/d/x', 'win32')).toBe('D:\\x')
    expect(fromGitBash('/d/x', 'linux')).toBe('/d/x')
    expect(fromGitBash('/d/x', 'darwin')).toBe('/d/x')
  })
})

describe('samePath, isInside and relativeInside', () => {
  it.each([
    {
      name: 'AC1: Windows, another case',
      platform: 'win32',
      a: 'D:\\repos\\pay',
      b: 'd:\\Repos\\PAY',
      same: true,
    },
    {
      name: 'Windows, a trailing separator',
      platform: 'win32',
      a: 'D:\\repos\\pay\\',
      b: 'D:\\repos\\pay',
      same: true,
    },
    {
      name: 'AC1: macOS, another case',
      platform: 'darwin',
      a: '/Users/u/Pay',
      b: '/Users/u/pay',
      same: true,
    },
    {
      name: 'AC1: Ubuntu, another case',
      platform: 'linux',
      a: '/repos/Pay',
      b: '/repos/pay',
      same: false,
    },
  ] as const)('$name', ({ platform, a, b, same }) => {
    expect(samePath(a, b, platform)).toBe(same)
  })

  it.each([
    {
      name: 'AC1: Windows, a child in another case',
      platform: 'win32',
      base: 'D:\\repos\\pay',
      path: 'd:\\REPOS\\pay\\src',
      inside: true,
    },
    {
      name: 'AC1: Windows, a longer name is not inside',
      platform: 'win32',
      base: 'D:\\repos\\pay',
      path: 'D:\\repos\\payments',
      inside: false,
    },
    {
      name: 'the base itself',
      platform: 'win32',
      base: 'D:\\repos\\pay',
      path: 'D:\\repos\\pay',
      inside: true,
    },
    {
      name: 'Windows, another drive',
      platform: 'win32',
      base: 'D:\\repos\\pay',
      path: 'C:\\repos\\pay\\x',
      inside: false,
    },
    {
      name: 'macOS, a child in another case',
      platform: 'darwin',
      base: '/Users/u/wt',
      path: '/users/U/WT/src/a.ts',
      inside: true,
    },
    {
      name: 'Ubuntu, a child in another case',
      platform: 'linux',
      base: '/u/wt',
      path: '/U/wt/src',
      inside: false,
    },
    { name: 'a root', platform: 'linux', base: '/', path: '/any/thing', inside: true },
  ] as const)('$name', ({ platform, base, path, inside }) => {
    expect(isInside(base, path, platform)).toBe(inside)
  })

  it.each([
    { platform: 'win32', base: 'D:\\wt', path: 'd:\\WT\\src\\a.ts', rel: 'src/a.ts' },
    { platform: 'win32', base: 'D:\\wt', path: 'D:\\wt', rel: '' },
    {
      platform: 'darwin',
      base: '/Users/u/wt',
      path: '/users/u/wt/db/Migrations/1.ts',
      rel: 'db/Migrations/1.ts',
    },
    { platform: 'linux', base: '/wt', path: '/wt/a/b.ts', rel: 'a/b.ts' },
    { platform: 'linux', base: '/wt', path: '/elsewhere/b.ts', rel: null },
  ] as const)('$platform: $path relative to $base is $rel', ({ platform, base, path, rel }) => {
    expect(relativeInside(base, path, platform)).toBe(rel)
  })
})

describe('canonicalPath', () => {
  const windows = disk(
    'win32',
    ['C:\\Users\\longname\\x', 'C:\\Users\\longname', 'C:\\Users', 'C:\\'],
    {
      'C:\\Users\\LONGNA~1': 'C:\\Users\\longname',
    },
  )
  const ubuntu = disk('linux', ['/srv/wt', '/srv', '/'])

  it.each([
    {
      name: 'AC1: Windows, an 8.3 short name becomes the long one',
      platform: 'win32',
      realpath: windows,
      path: 'C:\\Users\\LONGNA~1\\x',
      is: 'C:\\Users\\longname\\x',
    },
    {
      name: 'Windows, the disk’s case for what exists, the rest as given',
      platform: 'win32',
      realpath: windows,
      path: 'c:\\USERS\\LONGNAME\\x\\New.ts',
      is: 'C:\\Users\\longname\\x\\New.ts',
    },
    {
      name: 'AC1: Windows, a .. segment with backslashes has none',
      platform: 'win32',
      realpath: windows,
      path: 'C:\\Users\\..\\x',
      is: null,
    },
    {
      name: 'Windows, a relative path has none',
      platform: 'win32',
      realpath: windows,
      path: 'Users\\x',
      is: null,
    },
    {
      name: 'Ubuntu, a file not there yet',
      platform: 'linux',
      realpath: ubuntu,
      path: '/srv/wt/a.ts',
      is: '/srv/wt/a.ts',
    },
    {
      name: 'Ubuntu, a . segment has none',
      platform: 'linux',
      realpath: ubuntu,
      path: '/srv/./wt',
      is: null,
    },
  ] as const)('$name', ({ platform, realpath, path, is }) => {
    expect(canonicalPath(path, { platform, realpath })).toBe(is)
  })

  it('has none for an error other than a missing path', () => {
    const denied = () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }
    expect(canonicalPath('/srv/x', { platform: 'linux', realpath: denied })).toBeNull()
  })
})
