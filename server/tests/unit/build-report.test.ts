import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  baseRunRefusal,
  BAD_COUNTS,
  BLANK_FAILING_LINE,
  COUNTS_NOT_QUOTED,
  LOAD_ONLY,
  NO_BASE_COMMIT,
  NO_CALL,
  refusalOf,
  type BaseRunEntry,
  type BashCall,
  type BuildEntry,
} from '../../src/modules/mcp/build-report.js'

const CMD = 'sh tally.sh'
const TALLY = 'runs 3 passed 2 failed 1'
const FULL = 'abc1234def567890abc1234def567890abc12345'
const HASH = FULL.slice(0, 7)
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
const MERGE_BASE = call(`${FULL}\n`, 'git merge-base HEAD origin/main')
const ids = ['AC1', 'AC2']

interface Row {
  name: string
  entry: BaseRunEntry
  calls: BashCall[]
  expected: string | null
}
const ROWS: Row[] = [
  {
    name: 'a valid entry',
    entry: entry(),
    calls: [call(TALLY), MERGE_BASE],
    expected: null,
  },
  {
    name: 'an unknown criterion',
    entry: entry({ criterion: 'AC9' }),
    calls: [MERGE_BASE],
    expected: 'the spec has no criterion AC9',
  },
  {
    name: 'runs 0',
    entry: entry({ runs: 0, passed: 0, failed: 0 }),
    calls: [MERGE_BASE],
    expected: BAD_COUNTS,
  },
  {
    name: 'counts that do not add up',
    entry: entry({ runs: 5 }),
    calls: [MERGE_BASE],
    expected: BAD_COUNTS,
  },
  {
    name: 'a quoted line of only space',
    entry: entry({ quoted_lines: [TALLY, '   '] }),
    calls: [call(TALLY), MERGE_BASE],
    expected: 'quoted line 2 is blank',
  },
  {
    name: 'a quoted line blank once ANSI escapes are removed',
    entry: entry({ quoted_lines: ['\u001b[0m '] }),
    calls: [call(TALLY), MERGE_BASE],
    expected: 'quoted line 1 is blank',
  },
  {
    name: 'counts larger than the quoted tally shows',
    entry: entry({ runs: 50, passed: 47, failed: 3 }),
    calls: [call('runs 3 passed 3 failed 0'), MERGE_BASE],
    expected: COUNTS_NOT_QUOTED,
  },
  {
    name: 'counts that appear only inside longer numbers',
    entry: entry({ quoted_lines: ['runs 13 passed 12 failed 11'] }),
    calls: [call('runs 13 passed 12 failed 11'), MERGE_BASE],
    expected: COUNTS_NOT_QUOTED,
  },
  {
    name: 'counts shown across two quoted lines',
    entry: entry({ quoted_lines: ['runs 3', 'passed 2, failed 1'] }),
    calls: [call('runs 3\npassed 2, failed 1'), MERGE_BASE],
    expected: null,
  },
  {
    name: 'a command no call ran',
    entry: entry(),
    calls: [call(TALLY, 'ls'), MERGE_BASE],
    expected: NO_CALL,
  },
  {
    name: 'a second quoted line missing',
    entry: entry({ quoted_lines: [TALLY, 'absent line'] }),
    calls: [call(TALLY), MERGE_BASE],
    expected:
      'the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed) does not contain quoted line 2',
  },
  {
    name: 'a hash in no call',
    entry: entry(),
    calls: [call(TALLY)],
    expected: NO_BASE_COMMIT,
  },
  {
    name: 'a hash only in a git merge-base call’s command',
    entry: entry(),
    calls: [call(TALLY), call('', `git merge-base HEAD origin/main # ${HASH}`)],
    expected: NO_BASE_COMMIT,
  },
  {
    name: 'a hash printed by a call other than git merge-base',
    entry: entry(),
    calls: [call(TALLY), call(FULL, 'git rev-parse HEAD')],
    expected: NO_BASE_COMMIT,
  },
  {
    name: 'a hash inside the merge-base commit, not at its start',
    entry: entry({ base_commit: FULL.slice(3, 10) }),
    calls: [call(TALLY), MERGE_BASE],
    expected: NO_BASE_COMMIT,
  },
  {
    name: 'the whole merge-base commit',
    entry: entry({ base_commit: FULL }),
    calls: [call(TALLY), MERGE_BASE],
    expected: null,
  },
  {
    name: 'a merge-base run with git -C',
    entry: entry(),
    calls: [call(TALLY), call(FULL, 'git -C /work merge-base HEAD origin/main')],
    expected: null,
  },
  {
    name: 'a line present only once ANSI escapes are removed',
    entry: entry(),
    calls: [call(`\u001b[32m${TALLY}\u001b[0m`), MERGE_BASE],
    expected: null,
  },
  {
    name: 'a command differing only by surrounding space',
    entry: entry({ command: `  ${CMD}\n` }),
    calls: [call(TALLY), MERGE_BASE],
    expected: null,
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
  it.each(ROWS)('$name', ({ entry: e, calls, expected }) => {
    expect(baseRunRefusal(e, calls, ids)).toBe(expected)
  })

  it('build-report.ts imports nothing from db/', () => {
    const source = readFileSync(
      new URL('../../src/modules/mcp/build-report.ts', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/from '[^']*db\//)
  })
})
