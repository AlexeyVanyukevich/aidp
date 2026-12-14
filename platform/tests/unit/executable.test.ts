import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  checkExecutable,
  ConfigurationError,
  findExecutable,
  resolveExecutable,
  type FileKind,
} from '../../src/index.js'

function refusal(run: () => unknown): string {
  let error: unknown
  try {
    run()
  } catch (e) {
    error = e
  }
  expect(error).toBeInstanceOf(ConfigurationError)
  const message = (error as ConfigurationError).message
  expect(message).not.toContain('\n')
  return message
}

// A symlink and execute bits need a POSIX file system: these rows are the rules macOS and Ubuntu
// keep, on real files.
describe.runIf(process.platform !== 'win32')('checkExecutable on POSIX', () => {
  let root = ''
  const at = (...parts: string[]) => join(root, ...parts)

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'exe-'))
    writeFileSync(at('claude'), '#!/bin/sh\n')
    chmodSync(at('claude'), 0o755)
    writeFileSync(at('plain'), 'x')
    chmodSync(at('plain'), 0o644)
    mkdirSync(at('adir'))
    symlinkSync(at('claude'), at('link'))
    mkdirSync(at('empty'))
    mkdirSync(at('bin'))
    writeFileSync(at('bin', 'tool'), '#!/bin/sh\n')
    chmodSync(at('bin', 'tool'), 0o755)
    mkdirSync(at('cwd'))
    writeFileSync(at('cwd', 'tool'), '#!/bin/sh\n')
    chmodSync(at('cwd', 'tool'), 0o755)
  })

  interface Row {
    name: string
    value: () => string
    path: () => string
    cwd?: () => string
    /** The path it resolves to, or null when it is refused. */
    resolves: (() => string) | null
    reason?: string
  }
  const ROWS: Row[] = [
    {
      name: 'absolute executable',
      value: () => at('claude'),
      path: () => '',
      resolves: () => at('claude'),
    },
    {
      name: 'symlink to executable',
      value: () => at('link'),
      path: () => '',
      resolves: () => at('link'),
    },
    {
      name: 'bare name after a PATH entry without it',
      value: () => 'tool',
      path: () => `${at('empty')}:${at('bin')}`,
      resolves: () => at('bin', 'tool'),
    },
    {
      name: 'absolute missing',
      value: () => at('nope'),
      path: () => '',
      resolves: null,
      reason: 'does not exist',
    },
    {
      name: 'directory',
      value: () => at('adir'),
      path: () => '',
      resolves: null,
      reason: 'not a regular file',
    },
    {
      name: 'no execute permission',
      value: () => at('plain'),
      path: () => '',
      resolves: null,
      reason: 'not executable',
    },
    {
      name: 'relative with slash',
      value: () => 'bin/claude',
      path: () => at('bin'),
      resolves: null,
      reason: 'relative path',
    },
    {
      name: 'dot-slash',
      value: () => './claude',
      path: () => at('bin'),
      resolves: null,
      reason: 'relative path',
    },
    {
      name: 'bare name nowhere',
      value: () => 'tool',
      path: () => at('empty'),
      resolves: null,
      reason: 'not found on the runner',
    },
    {
      name: 'bare name in relative entry',
      value: () => 'tool',
      path: () => 'cwd',
      cwd: () => root,
      resolves: null,
      reason: 'not found on the runner',
    },
    {
      name: 'empty PATH entry with cwd executable',
      value: () => 'tool',
      path: () => `${at('empty')}:`,
      cwd: () => at('cwd'),
      resolves: null,
      reason: 'not found on the runner',
    },
  ]

  const original = process.cwd()
  afterEach(() => process.chdir(original))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it.each(ROWS)('$name', ({ value, path, cwd, resolves, reason }) => {
    if (cwd !== undefined) process.chdir(cwd())
    if (resolves !== null) {
      expect(checkExecutable('CLAUDE_BIN', value(), path())).toBe(resolves())
      return
    }
    const message = refusal(() => checkExecutable('CLAUDE_BIN', value(), path()))
    expect(message).toContain(`CLAUDE_BIN=${value()}: `)
    expect(message).toContain('absolute path')
    expect(message).toContain('PATH')
    expect(message).toContain(reason ?? '')
  })
})

// Windows' rules, on an injected file system that compares names as NTFS does, ignoring case, so
// every row runs on any OS.
describe('resolveExecutable on Windows', () => {
  const FILES: Record<string, FileKind> = {
    'c:\\tools\\claude.exe': 'file',
    'c:\\tools\\gh.exe': 'file',
    'c:\\npm\\claude.cmd': 'file',
    'c:\\npm\\claude.exe.bak': 'file',
    'c:\\bin\\other.bat': 'file',
    'c:\\bin\\script.js': 'file',
    'd:\\tools\\claude.exe': 'file',
    'd:\\tools\\adir': 'directory',
  }
  const stat = (file: string): FileKind | null => FILES[file.toLowerCase()] ?? null

  interface Row {
    name: string
    value: string
    path?: string
    pathext?: string
    resolves?: string
    reason?: string
  }
  const ROWS: Row[] = [
    {
      name: 'AC10: a bare name found in the second ; entry',
      value: 'claude',
      path: 'C:\\empty;C:\\tools',
      resolves: 'C:\\tools\\claude.exe',
    },
    {
      name: 'AC10: a .cmd earlier on PATH is refused, naming it',
      value: 'claude',
      path: 'C:\\npm;C:\\tools',
      reason: 'C:\\npm\\claude.cmd',
    },
    {
      name: 'AC10: an absolute path with backslashes',
      value: 'D:\\tools\\claude.exe',
      resolves: 'D:\\tools\\claude.exe',
    },
    {
      name: 'AC10: an absolute path with forward slashes',
      value: 'D:/tools/claude.exe',
      resolves: 'D:\\tools\\claude.exe',
    },
    { name: 'AC10: a relative path', value: 'tools\\claude.exe', reason: 'relative path' },
    {
      name: 'AC10: a name in another case',
      value: 'CLAUDE.EXE',
      path: 'C:\\tools',
      resolves: 'C:\\tools\\CLAUDE.EXE',
    },
    {
      name: 'AC10: a missing name',
      value: 'nothing',
      path: 'C:\\tools',
      reason: 'not found on the runner',
    },
    {
      name: 'a bare name that carries its extension is tried as given',
      value: 'claude.exe',
      path: 'C:\\tools',
      resolves: 'C:\\tools\\claude.exe',
    },
    {
      name: 'a bare .cmd given as such is refused',
      value: 'claude.cmd',
      path: 'C:\\npm',
      reason: 'C:\\npm\\claude.cmd',
    },
    {
      name: 'an absolute .bat is refused',
      value: 'C:\\bin\\other.bat',
      reason: 'C:\\bin\\other.bat',
    },
    {
      name: 'an absolute file that is not an .exe',
      value: 'C:\\bin\\script.js',
      reason: 'not an .exe',
    },
    { name: 'a drive-relative path', value: 'C:tools\\claude.exe', reason: 'relative path' },
    { name: 'a rooted path with no drive', value: '\\tools\\claude.exe', reason: 'relative path' },
    { name: 'an absolute missing file', value: 'C:\\tools\\nope.exe', reason: 'does not exist' },
    { name: 'a directory', value: 'D:\\tools\\adir', reason: 'not a regular file' },
    {
      name: 'relative PATH entries are skipped',
      value: 'claude',
      path: 'tools;C:\\tools',
      resolves: 'C:\\tools\\claude.exe',
    },
    {
      name: 'PATHEXT decides the extensions tried',
      value: 'claude',
      path: 'C:\\npm;C:\\tools',
      pathext: '.EXE',
      resolves: 'C:\\tools\\claude.exe',
    },
  ]

  it.each(ROWS)('$name', ({ value, path, pathext, resolves, reason }) => {
    const env = { PATH: path ?? '', ...(pathext === undefined ? {} : { PATHEXT: pathext }) }
    const resolve = () => resolveExecutable('CLAUDE_BIN', value, { platform: 'win32', env, stat })
    if (resolves !== undefined) {
      expect(resolve()).toBe(resolves)
      return
    }
    const message = refusal(resolve)
    expect(message).toContain(`CLAUDE_BIN=${value}: `)
    expect(message).toContain(reason ?? '')
  })

  // A refusal names whose PATH was searched: the runner's unless the caller says otherwise.
  it.each([
    { whose: undefined, says: "the runner's PATH" },
    { whose: 'server', says: "the server's PATH" },
  ])('names $says', ({ whose, says }) => {
    const message = refusal(() =>
      resolveExecutable('GH_BIN', 'nothing', {
        platform: 'win32',
        env: { PATH: 'C:\\tools' },
        stat,
        ...(whose === undefined ? {} : { whose }),
      }),
    )
    expect(message).toContain(`not found on ${says}`)
    expect(message).toContain(`a bare name found on ${says}`)
    if (whose !== undefined) expect(message).not.toContain('runner')
  })

  it('reads the variable spelt Path', () => {
    expect(
      resolveExecutable('GH_BIN', 'gh', { platform: 'win32', env: { Path: 'C:\\tools' }, stat }),
    ).toBe('C:\\tools\\gh.exe')
  })

  // Each variable's refusal names the installer that gives its own .exe, and no other.
  it.each([
    {
      name: 'CLAUDE_BIN',
      value: 'claude',
      names: "Claude Code's native installer gives claude.exe",
    },
    {
      name: 'GH_BIN',
      value: 'C:\\npm\\claude.cmd',
      names: "the GitHub CLI's installer gives gh.exe",
    },
  ])('says how to fix a shim in $name', ({ name, value, names }) => {
    const message = refusal(() =>
      resolveExecutable(name, value, { platform: 'win32', env: { PATH: 'C:\\npm' }, stat }),
    )
    expect(message).toContain('without a shell')
    expect(message).toContain(names)
    expect(message).not.toContain(name === 'GH_BIN' ? 'claude.exe)' : 'gh.exe')
  })
})

// A program the caller can do without (AIDP-298): a bare name nowhere on PATH is null, never a
// refusal, while every other refusal stands, a shim and a file that cannot be started included.
describe('findExecutable on Windows', () => {
  const FILES: Record<string, FileKind> = {
    'c:\\tools\\gh.exe': 'file',
    'c:\\npm\\gh.cmd': 'file',
    'c:\\bin\\gh.bat': 'file',
  }
  const stat = (file: string): FileKind | null => FILES[file.toLowerCase()] ?? null

  interface Row {
    name: string
    value: string
    path: string
    /** The path found, null when there is none, or the refusal's reason. */
    finds: string | null | { refuses: string }
  }
  const ROWS: Row[] = [
    { name: 'a bare name nowhere is null', value: 'gh', path: 'C:\\empty', finds: null },
    { name: 'an empty PATH is null', value: 'gh', path: '', finds: null },
    {
      name: 'a bare name found as an .exe',
      value: 'gh',
      path: 'C:\\empty;C:\\tools',
      finds: 'C:\\tools\\gh.exe',
    },
    {
      name: 'a .cmd found first is refused, naming it',
      value: 'gh',
      path: 'C:\\npm;C:\\tools',
      finds: { refuses: 'C:\\npm\\gh.cmd' },
    },
    {
      name: 'a .bat found is refused, naming it',
      value: 'gh',
      path: 'C:\\bin',
      finds: { refuses: 'C:\\bin\\gh.bat' },
    },
    {
      name: 'an absolute path that is missing is refused',
      value: 'C:\\tools\\nope.exe',
      path: 'C:\\tools',
      finds: { refuses: 'does not exist' },
    },
  ]

  it.each(ROWS)('$name', ({ value, path, finds }) => {
    const find = () =>
      findExecutable('GH_BIN', value, { platform: 'win32', env: { PATH: path }, stat })
    if (finds === null || typeof finds === 'string') {
      expect(find()).toBe(finds)
      return
    }
    const message = refusal(find)
    expect(message).toContain(`GH_BIN=${value}: `)
    expect(message).toContain(finds.refuses)
  })
})

// The same on a POSIX file system. A gh on PATH that cannot be executed is passed over, as before,
// when a later one can; with no other it is refused, not taken for no gh at all: the owner
// installed one, and starting without it would hide that it does not work.
describe.runIf(process.platform !== 'win32')('findExecutable on POSIX', () => {
  let root = ''
  const at = (...parts: string[]) => join(root, ...parts)

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'find-'))
    for (const dir of ['empty', 'bin', 'plain']) mkdirSync(at(dir))
    writeFileSync(at('bin', 'gh'), '#!/bin/sh\n')
    chmodSync(at('bin', 'gh'), 0o755)
    writeFileSync(at('plain', 'gh'), 'x')
    chmodSync(at('plain', 'gh'), 0o644)
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  interface Row {
    name: string
    value: () => string
    path: () => string
    finds: (() => string) | null | { refuses: string }
  }
  const ROWS: Row[] = [
    {
      name: 'a bare name nowhere is null',
      value: () => 'gh',
      path: () => at('empty'),
      finds: null,
    },
    {
      name: 'a bare name found executable',
      value: () => 'gh',
      path: () => `${at('empty')}:${at('bin')}`,
      finds: () => at('bin', 'gh'),
    },
    // As a shell does, and as resolveExecutable does: a later gh that works is the answer.
    {
      name: 'a gh that cannot be executed is passed over for a later one that can',
      value: () => 'gh',
      path: () => `${at('plain')}:${at('bin')}`,
      finds: () => at('bin', 'gh'),
    },
    {
      name: 'a gh that cannot be executed, and no other, is refused',
      value: () => 'gh',
      path: () => `${at('empty')}:${at('plain')}`,
      finds: { refuses: 'not executable' },
    },
    {
      name: 'an absolute path that is missing is refused',
      value: () => at('nope'),
      path: () => at('bin'),
      finds: { refuses: 'does not exist' },
    },
  ]

  it.each(ROWS)('$name', ({ value, path, finds }) => {
    const find = () =>
      findExecutable('GH_BIN', value(), { platform: 'linux', env: { PATH: path() } })
    if (finds === null) {
      expect(find()).toBeNull()
      return
    }
    if (typeof finds === 'function') {
      expect(find()).toBe(finds())
      return
    }
    const message = refusal(find)
    expect(message).toContain(`GH_BIN=${value()}: `)
    expect(message).toContain(finds.refuses)
  })
})
