import { describe, expect, it } from 'vitest'
import {
  fixInstruction,
  missingPrerequisite,
  refusalInTestOutput,
  testCommandReport,
  testCommandReportFallback,
} from '../../src/test-command.js'

// Lines follow those quoted in AIDP-14's description.
const ROWS = [
  {
    name: 'a session limit line',
    output: "ok\nYou've hit your session limit · resets 4am\n",
    kind: 'usage_limit',
  },
  {
    name: 'a weekly limit line, indented',
    output: "\t You've hit your weekly limit\r\n",
    kind: 'usage_limit',
  },
  {
    name: 'Claude Code’s failed sign-in line',
    output: 'Failed to authenticate: OAuth session expired and could not be refreshed\n',
    kind: 'sign_in',
  },
  {
    name: 'an application’s own sign-in failure, logged by a failing test (constructed)',
    output: 'Failed to authenticate user: invalid token\n',
    kind: null,
  },
  {
    name: 'an application’s sign-in failure with a colon (constructed)',
    output: 'Failed to authenticate: invalid token\n',
    kind: null,
  },
  { name: 'a quoted limit', output: `expected: "You've hit your session limit"`, kind: null },
  { name: 'a mid-line sign-in text', output: 'Error: Failed to authenticate', kind: null },
  { name: 'nothing', output: '', kind: null },
]

describe('refusalInTestOutput', () => {
  it.each(ROWS)('$name', ({ output, kind }) => {
    expect(refusalInTestOutput(output)?.kind ?? null).toBe(kind)
  })
})

const REPORTS = [
  {
    name: 'testCommandReport',
    text: () =>
      testCommandReport('npm test', { exitCode: 1, output: 'x', truncated: false, sleptMs: 0 }),
  },
  { name: 'testCommandReportFallback', text: () => testCommandReportFallback('npm test') },
]

describe('what the builder is told about a failing file outside the plan', () => {
  it.each(REPORTS)('$name asks for the file when the branch breaks it', ({ text }) => {
    const t = text()
    for (const word of ['request_approval', 'out_of_plan', 'say so', "only the plan's files"])
      expect(t).toContain(word)
  })
})

const SLEPT = [
  { name: '15 min 54 s', sleptMs: 954_000, said: '15 min 54 s' },
  { name: 'less than a second', sleptMs: 1, said: '1 s' },
  { name: 'seconds alone, rounded', sleptMs: 39_600, said: '40 s' },
  { name: 'whole minutes', sleptMs: 1_800_000, said: '30 min' },
  { name: 'hours and minutes', sleptMs: 5_400_000, said: '1 h 30 min' },
  { name: 'whole hours', sleptMs: 86_400_000, said: '24 h' },
  { name: 'nothing slept', sleptMs: 0, said: null },
]

describe('the slept time in the report Build reads', () => {
  it.each(SLEPT)('AC9: $name', ({ sleptMs, said }) => {
    const run = { exitCode: 1, output: 'x', truncated: false, sleptMs }
    const lines = testCommandReport('npm test', run).split('\n')
    expect(lines.filter((line) => line.includes('machine slept'))).toEqual(
      said === null ? [] : [`The machine slept for ${said} while the command ran.`],
    )
  })
})

describe('fixInstruction', () => {
  const text = fixInstruction({ worktree: '/wt', command: 'npm test', base: 'main' })
  it.each(['Allow files', 'origin/main', 'also'])('says %s', (word) => {
    expect(text).toContain(word)
  })
  it('no longer says a path outside the plan ends the run', () => {
    expect(text).not.toContain('ends the run')
  })
})

const PREREQUISITE_ROWS: { name: string; output: string; line: string | null }[] = [
  {
    name: 'charter’s Docker not installed line',
    output: '✗ Docker is not installed.\n',
    line: 'Docker is not installed.',
  },
  {
    name: 'charter’s Docker not running line',
    output: 'Formatting ok\n✗ Docker is installed but not running.\n',
    line: 'Docker is installed but not running.',
  },
  {
    name: 'the Chromium line',
    output: '✗ Chromium cannot start.\n',
    line: 'Chromium cannot start.',
  },
  {
    name: 'the Chromium line without the sign',
    output: 'Chromium cannot start.',
    line: 'Chromium cannot start.',
  },
  {
    name: 'the Chromium line, indented',
    output: '  \t✗ Chromium cannot start.  \r\n',
    line: 'Chromium cannot start.',
  },
  {
    name: 'the Docker line in mid-line',
    output: 'error: Docker is not installed.\n',
    line: null,
  },
  {
    name: 'the Chromium line in mid-line',
    output: 'log: ✗ Chromium cannot start.\n',
    line: null,
  },
  { name: 'a missing npm script', output: 'npm error Missing script: "test"\n', line: null },
  { name: 'an empty output', output: '', line: null },
]

describe('missingPrerequisite', () => {
  it.each(PREREQUISITE_ROWS)('$name', ({ output, line }) => {
    expect(missingPrerequisite(output)).toBe(line)
  })
})
