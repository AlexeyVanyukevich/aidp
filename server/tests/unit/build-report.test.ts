import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  baseRunRefusal,
  BAD_COUNTS,
  NO_BASE_COMMIT,
  NO_CALL,
  type BaseRunEntry,
  type BashCall,
} from '../../src/modules/mcp/build-report.js'

const CMD = 'sh tally.sh'
const HASH = 'abc1234'
const entry = (over: Partial<BaseRunEntry> = {}): BaseRunEntry => ({
  criterion: 'AC1',
  command: CMD,
  base_commit: HASH,
  runs: 3,
  passed: 2,
  failed: 1,
  quoted_lines: ['runs 3 passed 2 failed 1'],
  ...over,
})
const call = (output: string, command = CMD): BashCall => ({ command, output })
const NAMES = call('', `git merge-base HEAD origin/main # ${HASH}`)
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
    calls: [call(`runs 3 passed 2 failed 1\n${HASH}`)],
    expected: null,
  },
  {
    name: 'an unknown criterion',
    entry: entry({ criterion: 'AC9' }),
    calls: [call(HASH)],
    expected: 'the spec has no criterion AC9',
  },
  {
    name: 'runs 0',
    entry: entry({ runs: 0, passed: 0, failed: 0 }),
    calls: [call(HASH)],
    expected: BAD_COUNTS,
  },
  {
    name: 'counts that do not add up',
    entry: entry({ runs: 5 }),
    calls: [call(HASH)],
    expected: BAD_COUNTS,
  },
  {
    name: 'a command no call ran',
    entry: entry(),
    calls: [call(`runs 3 passed 2 failed 1 ${HASH}`, 'ls')],
    expected: NO_CALL,
  },
  {
    name: 'a second quoted line missing',
    entry: entry({ quoted_lines: ['runs 3 passed 2 failed 1', 'absent line'] }),
    calls: [call(`runs 3 passed 2 failed 1 ${HASH}`)],
    expected:
      'the command ran in this Build phase, but the output kept from it (its last 64 KiB) does not contain quoted line 2',
  },
  {
    name: 'a hash in no call',
    entry: entry(),
    calls: [call('runs 3 passed 2 failed 1')],
    expected: NO_BASE_COMMIT,
  },
  {
    name: 'a hash only in a call’s command',
    entry: entry(),
    calls: [call('runs 3 passed 2 failed 1'), NAMES],
    expected: null,
  },
  {
    name: 'a hash only in another call’s output',
    entry: entry(),
    calls: [call('runs 3 passed 2 failed 1'), call(HASH, 'git rev-parse HEAD')],
    expected: null,
  },
  {
    name: 'a line present only once ANSI escapes are removed',
    entry: entry(),
    calls: [call(`\u001b[32mruns 3 passed 2 failed 1\u001b[0m ${HASH}`)],
    expected: null,
  },
  {
    name: 'a command differing only by surrounding space',
    entry: entry({ command: `  ${CMD}\n` }),
    calls: [call(`runs 3 passed 2 failed 1 ${HASH}`)],
    expected: null,
  },
  {
    name: 'a failing criterion and command',
    entry: entry({ criterion: 'AC9' }),
    calls: [call(HASH, 'ls')],
    expected: 'the spec has no criterion AC9',
  },
]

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
