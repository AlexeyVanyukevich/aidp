import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HOME_ROWS, scanHomePaths } from './stream-fixtures-scrub-scan.js'

const DIR = join(import.meta.dirname, '../fixtures/stream')
const files = readdirSync(DIR).filter((f) => /\.(ndjson|stderr)$/.test(f))

describe.each(files)('the fixture %s', (file) => {
  it('holds no home directory', () => {
    expect(scanHomePaths(DIR).filter((h) => h.file === file)).toEqual([])
  })
})

type Case = { row: string; hits: string[]; misses: string[] }
const CASES: Case[] = [
  {
    row: 'posix home',
    hits: ['/Users/standin/.claude', '/home/standin/x'],
    misses: ['~/.claude/projects/-tmp-x/memory/'],
  },
  {
    row: 'windows home',
    hits: [
      'C:\\Users\\standin\\x',
      'C:/Users/standin/x',
      'C:\\\\Users\\\\standin',
      'C:\\\\\\\\Users\\\\\\\\standin',
    ],
    misses: ['~/.claude/projects/-tmp-x/memory/'],
  },
  {
    row: 'home project slug',
    hits: ['-Users-standin-.claude', '-home-standin-x'],
    misses: ['~/.claude/projects/-private-var-folders-x/memory/'],
  },
]

describe.each(CASES)('the pattern row $row', ({ row, hits, misses }) => {
  const pattern = HOME_ROWS.find((r) => r.name === row)!.pattern
  it.each(hits)('matches %s', (text) => expect(pattern.test(text)).toBe(true))
  it.each(misses)('does not match %s', (text) => expect(pattern.test(text)).toBe(false))
})

describe('scanHomePaths', () => {
  it('names the file and row of a stand-in home directory, never the text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-'))
    try {
      writeFileSync(join(dir, 'a.ndjson'), '{"p":"/Users/standin/.claude"}\n')
      writeFileSync(join(dir, 'b.ndjson'), '{"p":"~/.claude"}\n')
      expect(scanHomePaths(dir)).toEqual([{ file: 'a.ndjson', row: 'posix home' }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
