import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ABSENT,
  addUndone,
  changedExcluded,
  growIgnored,
  readFingerprints,
  readIgnored,
  writeExcluded,
  writeIgnored,
  clearMark,
  clearUndone,
  readUndone,
  clearUntested,
  prepareRunDir,
  readAllowed,
  readApproved,
  readExcluded,
  readMark,
  readUntested,
  writeMark,
  writeUntested,
} from '../../src/phases/run-dir.js'
import { CLI_PATH } from '../../src/self.js'

const ENTRIES = [{ path: 'a/migrations/004_x.ts', content: 'a => <b> & c\r\n\n' }]
const READERS = {
  readAllowed: {
    read: readAllowed,
    file: 'allowed-files.json',
    missing: null,
    good: ['a', 'b'] as unknown,
    shape: 'an array of strings',
  },
  readApproved: {
    read: readApproved,
    file: 'approved-migrations.json',
    missing: [],
    good: ENTRIES as unknown,
    shape: 'an array of { path, content } entries',
  },
  readExcluded: {
    read: readExcluded,
    file: 'excluded-paths.json',
    missing: [],
    good: ['a', 'b'] as unknown,
    shape: 'an array of strings',
  },
} as const

interface Row {
  name: string
  reader: keyof typeof READERS
  /** The file's text; `directory` puts a directory at its path, which exists but cannot be read. */
  content: string | null | 'directory'
  /** What the reader returns; `missing` is the reader's own value for a missing file. */
  result: unknown | 'missing' | { throws: string }
}

const CASES: Row[] = (Object.keys(READERS) as (keyof typeof READERS)[]).flatMap((reader) => {
  const { file, good, shape: shapeText } = READERS[reader]
  const invalid = { throws: `${file} is not valid JSON` }
  const shape = { throws: `${file} is not ${shapeText}` }
  return [
    { name: `${reader}: missing file`, reader, content: null, result: 'missing' },
    { name: `${reader}: a good list`, reader, content: JSON.stringify(good), result: good },
    { name: `${reader}: not json`, reader, content: 'not json', result: invalid },
    { name: `${reader}: a string`, reader, content: '"abc"', result: shape },
    { name: `${reader}: an object`, reader, content: '{}', result: shape },
    { name: `${reader}: an array of numbers`, reader, content: '[1]', result: shape },
    ...(reader === 'readApproved'
      ? [
          {
            name: `${reader}: plain strings (the old form)`,
            reader,
            content: '["a"]',
            result: shape,
          },
          {
            name: `${reader}: an entry without content`,
            reader,
            content: '[{"path":"a"}]',
            result: shape,
          },
          {
            name: `${reader}: a content that is not a string`,
            reader,
            content: '[{"path":"a","content":1}]',
            result: shape,
          },
        ]
      : [
          {
            name: `${reader}: entries instead of strings`,
            reader,
            content: JSON.stringify(ENTRIES),
            result: shape,
          },
        ]),
    {
      name: `${reader}: present but unreadable`,
      reader,
      content: 'directory',
      result: { throws: `${file} cannot be read` },
    },
  ]
})

describe('the run directory’s base marks', () => {
  const MARKS = ['setup', 'build', 'tested', 'verify'] as const
  it.each(MARKS)('%s: null when missing, trimmed when written, null once cleared', (mark) => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-'))
    try {
      expect(readMark(dir, mark)).toBeNull()
      writeMark(dir, mark, 'abc123')
      expect(readFileSync(join(dir, `${mark}-base.txt`), 'utf8')).toBe('abc123')
      writeFileSync(join(dir, `${mark}-base.txt`), 'abc123\n')
      expect(readMark(dir, mark)).toBe('abc123')
      clearMark(dir, mark)
      expect(readMark(dir, mark)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the untested commits as a list, empty when missing or cleared', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-'))
    try {
      expect(readUntested(dir)).toEqual([])
      writeUntested(dir, [{ sha: 'abc1234', subject: 'fix: x' }])
      expect(readUntested(dir)).toEqual([{ sha: 'abc1234', subject: 'fix: x' }])
      writeFileSync(join(dir, 'untested-commits.json'), '["abc"]')
      expect(() => readUntested(dir)).toThrow('untested-commits.json is not an array')
      clearUntested(dir)
      expect(readUntested(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the run directory’s list readers', () => {
  it.each(CASES)('$name', ({ reader, content, result }) => {
    const { read, file, missing } = READERS[reader]
    const dir = mkdtempSync(join(tmpdir(), 'rd-'))
    try {
      if (content === 'directory') mkdirSync(join(dir, file))
      else if (content !== null) writeFileSync(join(dir, file), content)
      if (typeof result === 'object' && result !== null && 'throws' in result)
        expect(() => read(dir)).toThrow(result.throws)
      else expect(read(dir)).toEqual(result === 'missing' ? missing : result)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('prepareRunDir settings', () => {
  interface Row {
    name: string
    env: Record<string, string | undefined>
    rule: string
    platform?: NodeJS.Platform
    home?: string
  }
  const rows: Row[] = [
    {
      name: 'AC13: Windows, dir unset',
      env: {},
      platform: 'win32',
      home: 'C:\\Users\\u',
      rule: 'Read(//c/Users/u/.claude/projects/**/tool-results/**)',
    },
    {
      name: 'AC13: Windows, dir set with forward slashes and a trailing one',
      env: { CLAUDE_CONFIG_DIR: 'D:/cfg/claude/' },
      platform: 'win32',
      home: 'C:\\Users\\u',
      rule: 'Read(//d/cfg/claude/projects/**/tool-results/**)',
    },
    {
      name: 'dir set',
      env: { CLAUDE_CONFIG_DIR: '/tmp/cfg' },
      rule: 'Read(//tmp/cfg/projects/**/tool-results/**)',
    },
    {
      name: 'dir with trailing slash',
      env: { CLAUDE_CONFIG_DIR: '/tmp/cfg/' },
      rule: 'Read(//tmp/cfg/projects/**/tool-results/**)',
    },
    {
      name: 'AC13: dir unset',
      env: {},
      rule: 'Read(//home/u/.claude/projects/**/tool-results/**)',
    },
    {
      name: 'dir empty',
      env: { CLAUDE_CONFIG_DIR: '' },
      rule: 'Read(//home/u/.claude/projects/**/tool-results/**)',
    },
  ]
  it.each(rows)(
    'writes the saved-results rule and the .claude/ rules: $name',
    ({ env, rule, platform, home }) => {
      const dir = mkdtempSync(join(tmpdir(), 'run-dir-'))
      try {
        prepareRunDir(dir, env, home ?? '/home/u', platform ?? 'linux')
        const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
        expect(settings.permissions).toEqual({
          allow: [rule, 'Edit(.claude/**)', 'Write(.claude/**)'],
        })
        expect(settings.attribution).toEqual({ commit: '', pr: '' })
        expect(Object.keys(settings.hooks)).toEqual([
          'PreToolUse',
          'PostToolUse',
          'PostToolUseFailure',
          'SubagentStart',
          'SubagentStop',
        ])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('AC5: writes every hook in exec form, and only the guard fails closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-dir-'))
    try {
      prepareRunDir(dir, {}, '/home/u', 'linux')
      const { hooks } = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
        hooks: Record<string, { hooks: Record<string, unknown>[] }[]>
      }
      const written = Object.fromEntries(
        Object.entries(hooks).map(([event, entries]) => [event, entries[0]?.hooks[0]]),
      )
      const exec = (args: string[], block: boolean) => ({
        type: 'command',
        command: process.execPath,
        args: [CLI_PATH, ...args],
        ...(block ? { onFailure: 'block' } : {}),
      })
      expect(written).toEqual({
        PreToolUse: exec(['guard'], true),
        PostToolUse: exec(['event', 'PostToolUse'], false),
        PostToolUseFailure: exec(['event', 'PostToolUseFailure'], false),
        SubagentStart: exec(['event', 'SubagentStart'], false),
        SubagentStop: exec(['event', 'SubagentStop'], false),
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('undone-paths.json', () => {
  it('reads empty when missing or unreadable, and adds sorted without repeats, until cleared', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-dir-'))
    try {
      expect(readUndone(dir)).toEqual([])
      writeFileSync(join(dir, 'undone-paths.json'), '{nope')
      expect(readUndone(dir)).toEqual([])
      rmSync(join(dir, 'undone-paths.json'))
      addUndone(dir, ['b', 'a'])
      addUndone(dir, ['a', 'c'])
      expect(readUndone(dir)).toEqual(['a', 'b', 'c'])
      clearUndone(dir)
      expect(readUndone(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('excluded-fingerprints.json and ignored-paths.json', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const made = () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-dir-'))
    const worktree = mkdtempSync(join(tmpdir(), 'wt-'))
    return { dir, worktree }
  }

  it('AC2: writing the excluded paths with a worktree maps each to its SHA-256, or the marker', () => {
    const { dir, worktree } = made()
    writeFileSync(join(worktree, 'a.txt'), 'one')
    writeExcluded(dir, ['a.txt', 'gone.txt'], worktree)
    expect(readFingerprints(dir)).toEqual({ 'a.txt': sha('one'), 'gone.txt': ABSENT })
    writeFileSync(join(worktree, 'a.txt'), 'two')
    writeExcluded(dir, ['a.txt'], worktree)
    expect(readFingerprints(dir)).toEqual({ 'a.txt': sha('two') })
  })

  interface ChangedRow {
    name: string
    fingerprints: Record<string, string> | null
    files: Record<string, string>
    changed: string[]
  }
  const CHANGED_ROWS: ChangedRow[] = [
    {
      name: 'same content',
      fingerprints: { 'a.txt': sha('x') },
      files: { 'a.txt': 'x' },
      changed: [],
    },
    {
      name: 'other content',
      fingerprints: { 'a.txt': sha('x') },
      files: { 'a.txt': 'y' },
      changed: ['a.txt'],
    },
    { name: 'now absent', fingerprints: { 'a.txt': sha('x') }, files: {}, changed: ['a.txt'] },
    { name: 'absent as recorded', fingerprints: { 'a.txt': ABSENT }, files: {}, changed: [] },
    {
      name: 'now present',
      fingerprints: { 'a.txt': ABSENT },
      files: { 'a.txt': 'x' },
      changed: ['a.txt'],
    },
    { name: 'no fingerprint for the path', fingerprints: {}, files: { 'a.txt': 'x' }, changed: [] },
    { name: 'no fingerprint file', fingerprints: null, files: { 'a.txt': 'x' }, changed: [] },
  ]
  it.each(CHANGED_ROWS)('AC3, AC11: changedExcluded: $name', (row) => {
    const { dir, worktree } = made()
    writeFileSync(join(dir, 'excluded-paths.json'), '["a.txt"]')
    if (row.fingerprints !== null)
      writeFileSync(join(dir, 'excluded-fingerprints.json'), JSON.stringify(row.fingerprints))
    for (const [p, t] of Object.entries(row.files)) writeFileSync(join(worktree, p), t)
    expect(changedExcluded(dir, worktree)).toEqual(row.changed)
  })

  it('AC4, AC11: ignored-paths.json is missing until written, and grows only once it exists', () => {
    const { dir } = made()
    expect(readIgnored(dir)).toBeNull()
    growIgnored(dir, ['x/'])
    expect(readIgnored(dir)).toBeNull()
    writeIgnored(dir, ['b/', 'a'])
    growIgnored(dir, ['a', 'c'])
    expect(readIgnored(dir)).toEqual(['a', 'b/', 'c'])
  })
})
