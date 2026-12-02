import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  baseRunRefusal,
  BAD_COUNTS,
  BLANK_FAILING_LINE,
  COUNTS_NOT_QUOTED,
  LOAD_ONLY,
  NO_CALL,
  refusalOf,
  type BaseRunEntry,
  type BashCall,
  type BuildEntry,
} from '../../src/modules/mcp/build-report.js'

const CMD = 'sh tally.sh'
const TALLY = 'runs 3 passed 2 failed 1'
const FULL = 'abc1234def567890abc1234def567890abc12345'
const ORIGIN = 'fedcba9876543210fedcba9876543210fedcba98'
const HEAD = '1111111222222233333334444444555555566666'
const HASH = FULL.slice(0, 7)
const RECORDED = [FULL, ORIGIN]
const NO_RECORDED =
  'the runner recorded no base commit for this Build phase: a base run is saved once the Build resumes or its next attempt starts'
const NONE_BEGUN = `the base commit begins none of the commits the runner recorded for this Build phase: ${FULL}, ${ORIGIN}`
const ids = ['AC1', 'AC2']
const entry = (over: Partial<BaseRunEntry> = {}): BaseRunEntry => ({
  criterion: 'AC1',
  command: CMD,
  base_commit: HASH,
  runs: 3,
  passed: 2,
  failed: 1,
  quoted_lines: [TALLY],
  ...over,
})
const call = (output: string, command = CMD): BashCall => ({ command, output })

interface Row {
  name: string
  entry: BaseRunEntry
  calls: BashCall[]
  recorded?: string[]
  expected: string | null
}
const ROWS: Row[] = [
  {
    name: 'a valid entry',
    entry: entry(),
    calls: [call(TALLY)],
    expected: null,
  },
  {
    name: 'an unknown criterion',
    entry: entry({ criterion: 'AC9' }),
    calls: [call(TALLY)],
    expected: 'the spec has no criterion AC9',
  },
  {
    name: 'runs 0',
    entry: entry({ runs: 0, passed: 0, failed: 0 }),
    calls: [call(TALLY)],
    expected: BAD_COUNTS,
  },
  {
    name: 'counts that do not add up',
    entry: entry({ runs: 5 }),
    calls: [call(TALLY)],
    expected: BAD_COUNTS,
  },
  {
    name: 'a quoted line of only space',
    entry: entry({ quoted_lines: [TALLY, '   '] }),
    calls: [call(TALLY)],
    expected: 'quoted line 2 is blank',
  },
  {
    name: 'a quoted line blank once ANSI escapes are removed',
    entry: entry({ quoted_lines: ['\u001b[0m '] }),
    calls: [call(TALLY)],
    expected: 'quoted line 1 is blank',
  },
  {
    name: 'counts larger than the quoted tally shows',
    entry: entry({ runs: 50, passed: 47, failed: 3 }),
    calls: [call('runs 3 passed 3 failed 0')],
    expected: COUNTS_NOT_QUOTED,
  },
  {
    name: 'counts that appear only inside longer numbers',
    entry: entry({ quoted_lines: ['runs 13 passed 12 failed 11'] }),
    calls: [call('runs 13 passed 12 failed 11')],
    expected: COUNTS_NOT_QUOTED,
  },
  {
    name: 'counts shown across two quoted lines',
    entry: entry({ quoted_lines: ['runs 3', 'passed 2, failed 1'] }),
    calls: [call('runs 3\npassed 2, failed 1')],
    expected: null,
  },
  {
    name: 'a command no call ran',
    entry: entry(),
    calls: [call(TALLY, 'ls')],
    expected: NO_CALL,
  },
  {
    name: 'a second quoted line missing',
    entry: entry({ quoted_lines: [TALLY, 'absent line'] }),
    calls: [call(TALLY)],
    expected:
      'the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed) does not contain quoted line 2',
  },
  {
    name: 'a hash in no call',
    entry: entry(),
    calls: [call(TALLY)],
    recorded: [],
    expected: NO_RECORDED,
  },
  {
    name: 'a 7-character prefix of the first recorded commit',
    entry: entry(),
    calls: [call(TALLY)],
    expected: null,
  },
  {
    name: 'the whole second recorded commit',
    entry: entry({ base_commit: ORIGIN }),
    calls: [call(TALLY)],
    expected: null,
  },
  {
    name: 'a hash a git merge-base HEAD HEAD call printed',
    entry: entry({ base_commit: HEAD.slice(0, 7) }),
    calls: [call(TALLY), call(`${HEAD}\n`, 'git merge-base HEAD HEAD')],
    expected: NONE_BEGUN,
  },
  {
    name: 'a hash inside a recorded commit, not at its start',
    entry: entry({ base_commit: FULL.slice(3, 10) }),
    calls: [call(TALLY)],
    expected: NONE_BEGUN,
  },
  {
    name: 'a merge-base call’s output with no recorded commit',
    entry: entry(),
    calls: [call(TALLY), call(`${FULL}\n`, 'git merge-base HEAD origin/main')],
    recorded: [],
    expected: NO_RECORDED,
  },
  {
    name: 'a line present only once ANSI escapes are removed',
    entry: entry(),
    calls: [call(`\u001b[32m${TALLY}\u001b[0m`)],
    expected: null,
  },
  {
    name: 'a command differing only by surrounding space',
    entry: entry({ command: `  ${CMD}\n` }),
    calls: [call(TALLY)],
    expected: null,
  },
  {
    name: 'a failing command check and a failing base check',
    entry: entry({ base_commit: HEAD.slice(0, 7) }),
    calls: [call(TALLY, 'ls')],
    expected: NO_CALL,
  },
  {
    name: 'a failing criterion and command',
    entry: entry({ criterion: 'AC9' }),
    calls: [call(HASH, 'ls')],
    expected: 'the spec has no criterion AC9',
  },
]

const FAILING = 'AssertionError: expected 1 to be 2'
const failing = (failing_line: string): BuildEntry => ({
  name: 'tests/unit/x.test.ts > adds',
  command: CMD,
  way: 'before_code',
  failing_line,
})
const TEST_ROWS: { name: string; entry: BuildEntry; calls: BashCall[]; expected: string | null }[] =
  [
    {
      name: 'a line its call printed',
      entry: failing(FAILING),
      calls: [call(FAILING)],
      expected: null,
    },
    {
      name: 'a failing line of only space',
      entry: failing('  '),
      calls: [call(FAILING)],
      expected: BLANK_FAILING_LINE,
    },
    {
      name: 'a failing line blank once ANSI escapes are removed',
      entry: failing('\u001b[31m\u001b[0m'),
      calls: [call(FAILING)],
      expected: BLANK_FAILING_LINE,
    },
    {
      name: 'a load failure',
      entry: failing("Error: Cannot find module '../x.js'"),
      calls: [call("Error: Cannot find module '../x.js'")],
      expected: LOAD_ONLY,
    },
    {
      name: 'a line the kept output lacks',
      entry: failing(FAILING),
      calls: [call('all passed')],
      expected:
        'the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed) does not contain the quoted failing line',
    },
  ]

describe('refusalOf', () => {
  it.each(TEST_ROWS)('$name', ({ entry: e, calls, expected }) => {
    expect(refusalOf(e, calls)).toBe(expected)
  })
})

describe('baseRunRefusal', () => {
  it.each(ROWS)('$name', ({ entry: e, calls, recorded, expected }) => {
    expect(baseRunRefusal(e, calls, ids, recorded ?? RECORDED)).toBe(expected)
  })

  it('build-report.ts imports nothing from db/', () => {
    const source = readFileSync(
      new URL('../../src/modules/mcp/build-report.ts', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/from '[^']*db\//)
    expect(source).not.toMatch(/MERGE_BASE|FULL_HASH/)
  })
})
