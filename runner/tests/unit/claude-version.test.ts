import { describe, expect, it } from 'vitest'
import {
  checkClaudeVersion,
  isUntestedClaudeVersion,
  MIN_CLAUDE_VERSION,
  TESTED_CLAUDE_SERIES,
  type VersionRun,
} from '../../src/claude-version.js'
import { ConfigurationError } from '../../src/config.js'

/** A stand-in for running `claude --version`: an answer, or a hang until the check gives up. */
type Answer = { stdout: string; status: number } | 'hang' | { error: string }

function stand(answer: Answer): VersionRun {
  return (_file, _args, signal) =>
    new Promise((resolve) => {
      if (answer === 'hang') {
        signal.addEventListener('abort', () => resolve({ status: null, stdout: '' }))
        return
      }
      if ('error' in answer) resolve({ status: null, stdout: '', error: answer.error })
      else resolve(answer)
    })
}

interface Row {
  name: string
  answer: Answer
  /** Undefined when the version passes; otherwise text the one-line refusal must hold. */
  refuses?: string
  /** The refusal is the untested-series one: it names the setting and never says `claude update`. */
  untested?: boolean
  allowUntested?: boolean
  /** What the passing check returns: the allowed-start line's needed text, or none. */
  line?: string[]
}
const ROWS: Row[] = [
  { name: 'the minimum passes', answer: { stdout: '2.1.295 (Claude Code)\n', status: 0 } },
  { name: 'a later version passes', answer: { stdout: '2.1.332 (Claude Code)\n', status: 0 } },
  {
    name: 'a later minor is refused',
    answer: { stdout: '2.2.0 (Claude Code)\n', status: 0 },
    refuses: '2.2.0',
    untested: true,
  },
  { name: 'a later patch of the series passes', answer: { stdout: '2.1.999\n', status: 0 } },
  {
    name: 'a later minor passes with the setting on and gives a line',
    answer: { stdout: '2.2.0 (Claude Code)\n', status: 0 },
    allowUntested: true,
    line: ['2.2.0', '2.1', 'CLAUDE_ALLOW_UNTESTED'],
  },
  {
    name: 'a tested version with the setting on gives no line',
    answer: { stdout: '2.1.332 (Claude Code)\n', status: 0 },
    allowUntested: true,
  },
  {
    name: 'below the minimum is refused with the setting on',
    answer: { stdout: '2.1.294 (Claude Code)\n', status: 0 },
    allowUntested: true,
    refuses: 'Claude Code 2.1.294',
  },
  {
    name: 'one below the minimum is refused',
    answer: { stdout: '2.1.294 (Claude Code)\n', status: 0 },
    refuses: 'Claude Code 2.1.294',
  },
  {
    name: 'the version this machine had is refused',
    answer: { stdout: '2.1.251 (Claude Code)\n', status: 0 },
    refuses: 'Claude Code 2.1.251',
  },
  {
    name: 'unreadable text is refused',
    answer: { stdout: 'garbage\n', status: 0 },
    refuses: '"garbage"',
  },
  {
    name: 'a non-zero exit is refused',
    answer: { stdout: '2.1.332 (Claude Code)\n', status: 1 },
    refuses: 'exited 1',
  },
  { name: 'a hang is refused', answer: 'hang', refuses: 'did not answer within' },
  { name: 'a failed start is refused', answer: { error: 'spawn EACCES' }, refuses: 'spawn EACCES' },
]

const UNTESTED: { text: string; untested: boolean }[] = [
  { text: '2.1.295', untested: false },
  { text: '2.1.332 (Claude Code)', untested: false },
  { text: '2.1.999', untested: false },
  { text: '2.0.5', untested: false },
  { text: '2.2.0', untested: true },
  { text: '2.10.0', untested: true },
  { text: '3.0.0 (Claude Code)', untested: true },
  { text: 'garbage', untested: false },
]

describe('isUntestedClaudeVersion', () => {
  it('names the series 2.1', () => {
    expect(TESTED_CLAUDE_SERIES).toBe('2.1')
  })
  it.each(UNTESTED)('AC1: $text is untested: $untested', ({ text, untested }) => {
    expect(isUntestedClaudeVersion(text)).toBe(untested)
  })
})

describe('checkClaudeVersion', () => {
  it.each(ROWS)('AC9: $name', async ({ answer, refuses, untested, allowUntested, line }) => {
    const check = checkClaudeVersion('C:\\tools\\claude.exe', {
      run: stand(answer),
      timeoutMs: 50,
      allowUntested: allowUntested ?? false,
    })
    if (refuses === undefined) {
      const result = await check
      if (line === undefined) expect(result).toBeUndefined()
      else for (const part of line) expect(result).toContain(part)
      return
    }
    const error = await check.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(ConfigurationError)
    const message = (error as ConfigurationError).message
    expect(message).not.toContain('\n')
    expect(message).toContain('CLAUDE_BIN=C:\\tools\\claude.exe: ')
    expect(message).toContain(refuses)
    if (untested === true) {
      expect(message).toContain(TESTED_CLAUDE_SERIES)
      expect(message).toContain('CLAUDE_ALLOW_UNTESTED')
      expect(message).not.toContain('claude update')
    } else {
      expect(message).toContain(MIN_CLAUDE_VERSION)
      expect(message).toContain('claude update')
    }
  })

  it('asks for --version and nothing else', async () => {
    const seen: string[][] = []
    await checkClaudeVersion('claude', {
      run: (file, args) => {
        seen.push([file, ...args])
        return Promise.resolve({ status: 0, stdout: '2.1.332 (Claude Code)' })
      },
      timeoutMs: 50,
    })
    expect(seen).toEqual([['claude', '--version']])
  })
})
