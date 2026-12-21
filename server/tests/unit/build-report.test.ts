import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  baseRunRefusal,
  BAD_COUNTS,
  BLANK_FAILING_LINE,
  CANNOT_RUN_NOTICE,
  CODE_FRAME,
  LOAD_ONLY,
  noticesOf,
  TYPEERROR_NOTICE,
  NO_CALL,
  NO_CALL_CD,
  NO_TALLY,
  refusalOf,
  renderBuildReport,
  tallyMismatch,
  tallyNotWholeLine,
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
    entry: entry({ runs: 50, passed: 47, failed: 3, quoted_lines: ['runs 3 passed 3 failed 0'] }),
    calls: [call('runs 3 passed 3 failed 0')],
    expected: tallyMismatch(1, { runs: 50, passed: 47, failed: 3 }),
  },
  {
    name: 'counts that appear only inside longer numbers',
    entry: entry({ quoted_lines: ['runs 13 passed 12 failed 11'] }),
    calls: [call('runs 13 passed 12 failed 11')],
    expected: tallyMismatch(1, { runs: 3, passed: 2, failed: 1 }),
  },
  {
    name: 'counts shown across two quoted lines',
    entry: entry({ quoted_lines: ['runs 3', 'passed 2, failed 1'] }),
    calls: [call('runs 3\npassed 2, failed 1')],
    expected: NO_TALLY,
  },
  {
    name: 'no tally, only runner lines',
    entry: entry({
      runs: 1,
      passed: 1,
      failed: 0,
      quoted_lines: ['Test Files  1 failed (1)', 'exit code 0'],
    }),
    calls: [call('Test Files  1 failed (1)\nexit code 0')],
    expected: NO_TALLY,
  },
  {
    name: 'a capitalised tally',
    entry: entry({ quoted_lines: ['Runs 3 passed 2 failed 1'] }),
    calls: [call('Runs 3 passed 2 failed 1')],
    expected: NO_TALLY,
  },
  {
    name: 'a tally with colons and commas',
    entry: entry({ quoted_lines: ['runs: 3, passed: 2, failed: 1'] }),
    calls: [call('runs: 3, passed: 2, failed: 1')],
    expected: NO_TALLY,
  },
  {
    name: 'a tally with two spaces',
    entry: entry({ quoted_lines: ['runs 3  passed 2 failed 1'] }),
    calls: [call('runs 3  passed 2 failed 1')],
    expected: NO_TALLY,
  },
  {
    name: 'a tally for the wrong counts on line 2',
    entry: entry({ quoted_lines: [TALLY, 'runs 3 passed 3 failed 0'] }),
    calls: [call(`${TALLY}\nruns 3 passed 3 failed 0`)],
    expected: tallyMismatch(2, { runs: 3, passed: 2, failed: 1 }),
  },
  {
    name: 'a tally wrapped in ANSI colour codes',
    entry: entry({ quoted_lines: [`\u001b[32m${TALLY}\u001b[0m`] }),
    calls: [call(`\u001b[32m${TALLY}\u001b[0m`)],
    expected: null,
  },
  {
    name: 'a tally with leading and trailing space',
    entry: entry({ quoted_lines: [`  ${TALLY}  `] }),
    calls: [call(TALLY)],
    expected: null,
  },
  {
    name: 'two identical tally lines',
    entry: entry({ quoted_lines: [TALLY, TALLY] }),
    calls: [call(TALLY)],
    expected: null,
  },
  {
    name: 'a tally beside a runner line',
    entry: entry({ quoted_lines: ['Tests  2 passed | 1 failed (3)', TALLY] }),
    calls: [call(`Tests  2 passed | 1 failed (3)\n${TALLY}`)],
    expected: null,
  },
  {
    name: 'a tally only inside a longer output line (prefix)',
    entry: entry(),
    calls: [call(`x${TALLY}`)],
    expected: tallyNotWholeLine(1),
  },
  {
    name: 'a tally only inside a longer output line (suffix)',
    entry: entry(),
    calls: [call('runs 3 passed 2 failed 12')],
    expected: tallyNotWholeLine(1),
  },
  {
    name: 'a tally on its own line among CRLF lines',
    entry: entry(),
    calls: [call(`head\n${TALLY}\r\ntail`)],
    expected: null,
  },
  {
    name: 'a command no call ran',
    entry: entry(),
    calls: [call(TALLY, 'ls')],
    expected: NO_CALL,
  },
  {
    name: 'a command with a cd prefix the call did not have',
    entry: entry({ command: `cd /w/server && ${CMD}` }),
    calls: [call(TALLY)],
    expected: NO_CALL_CD,
  },
  {
    name: 'a command with a cd prefix whose remainder matches no call',
    entry: entry({ command: 'cd /w && ls' }),
    calls: [call(TALLY)],
    expected: NO_CALL,
  },
  {
    name: 'a command equal to a call that began with cd',
    entry: entry({ command: `cd /w && ${CMD}` }),
    calls: [call(TALLY, `cd /w && ${CMD}`)],
    expected: null,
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
const cdFailing = (command: string): BuildEntry => ({ ...failing(FAILING), command })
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
      name: 'a cd prefix the call did not have',
      entry: cdFailing('cd /w/server && npx vitest run a.test.ts'),
      calls: [call(FAILING, 'npx vitest run a.test.ts')],
      expected: NO_CALL_CD,
    },
    {
      name: 'a double-quoted cd path with a space',
      entry: cdFailing('cd "/w/my dir" && npx vitest run a.test.ts'),
      calls: [call(FAILING, 'npx vitest run a.test.ts')],
      expected: NO_CALL_CD,
    },
    {
      name: 'a single-quoted cd path',
      entry: cdFailing("cd '/w/server' && npx vitest run a.test.ts"),
      calls: [call(FAILING, 'npx vitest run a.test.ts')],
      expected: NO_CALL_CD,
    },
    {
      name: 'a bare cd path',
      entry: cdFailing('cd server&&  npx vitest run a.test.ts'),
      calls: [call(FAILING, 'npx vitest run a.test.ts')],
      expected: NO_CALL_CD,
    },
    {
      name: 'a cd command whose remainder matches no call',
      entry: cdFailing('cd /w && ls'),
      calls: [call(FAILING, 'pwd')],
      expected: NO_CALL,
    },
    {
      name: 'a command with no cd while the call began with it',
      entry: cdFailing('npx vitest run a.test.ts'),
      calls: [call(FAILING, 'cd /w && npx vitest run a.test.ts')],
      expected: NO_CALL,
    },
    {
      name: 'a cd command equal to its call',
      entry: cdFailing('cd /w/server && npx vitest run a.test.ts'),
      calls: [call(FAILING, 'cd /w/server && npx vitest run a.test.ts')],
      expected: null,
    },
    {
      name: 'a line the kept output lacks',
      entry: failing(FAILING),
      calls: [call('all passed')],
      expected:
        'the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed) does not contain the quoted failing line; a command that fails keeps only its start, so run a failing command with long output again as `f=$(mktemp); <command> > "$f" 2>&1; s=$?; tail -c 8000 "$f"; rm -f "$f"; exit $s` and save that whole line as the command',
    },
    {
      name: 'a numbered code-frame line',
      entry: failing('108|     throw new GitError(command, output)'),
      calls: [call('108|     throw new GitError(command, output)')],
      expected: CODE_FRAME,
    },
    {
      name: 'a code-frame line with a > marker',
      entry: failing('> 108|     throw new GitError(command, output)'),
      calls: [call('> 108|     throw new GitError(command, output)')],
      expected: CODE_FRAME,
    },
    {
      name: 'a code-frame line with ANSI escapes',
      entry: failing('\u001b[31m108|     throw new GitError(command, output)\u001b[0m'),
      calls: [call('108|     throw new GitError(command, output)')],
      expected: CODE_FRAME,
    },
    {
      name: 'a code-frame line with a ❯ marker',
      entry: failing('❯ 108| throw new X()'),
      calls: [call('❯ 108| throw new X()')],
      expected: CODE_FRAME,
    },
    {
      name: 'a Playwright frame line with a space before the bar',
      entry: failing('> 108 |     await expect(x)'),
      calls: [call('> 108 |     await expect(x)')],
      expected: CODE_FRAME,
    },
    {
      name: 'a code-frame pointer line',
      entry: failing('     |     ^'),
      calls: [call('     |     ^')],
      expected: CODE_FRAME,
    },
    {
      name: 'a code-frame line whose command no call ran',
      entry: failing('108|     throw new GitError(command, output)'),
      calls: [call(FAILING, 'pwd')],
      expected: CODE_FRAME,
    },
    {
      name: 'a non-frame assertion error',
      entry: failing(FAILING),
      calls: [call(FAILING)],
      expected: null,
    },
    {
      name: 'a GitError line',
      entry: failing('GitError: git failed'),
      calls: [call('GitError: git failed')],
      expected: null,
    },
    {
      name: 'a line with a bar after text',
      entry: failing('expected a | b to equal c'),
      calls: [call('expected a | b to equal c')],
      expected: null,
    },
    {
      name: 'a line with digits after text before a bar',
      entry: failing('expected 108 | 2'),
      calls: [call('expected 108 | 2')],
      expected: null,
    },
  ]

describe('refusalOf', () => {
  it.each(TEST_ROWS)('$name', ({ entry: e, calls, expected }) => {
    expect(refusalOf(e, calls)).toBe(expected)
  })
})

const named = (name: string, line: string): BuildEntry => ({ ...failing(line), name })
const reasoned = (name: string, reason: 'guards_base' | 'refactor' | 'cannot_run'): BuildEntry => ({
  name,
  reason,
  why: 'because',
})
const NOTICE_ROWS: { name: string; entries: BuildEntry[]; expected: string[] }[] = [
  {
    name: 'a TypeError that is not a function',
    entries: [named('a', 'TypeError: keeperProblem is not a function')],
    expected: [`- a: ${TYPEERROR_NOTICE}`],
  },
  {
    name: 'a TypeError after a runner marker',
    entries: [named('a', 'FAIL TypeError: keeper.ensure is not a function')],
    expected: [`- a: ${TYPEERROR_NOTICE}`],
  },
  {
    name: 'a TypeError that is not about a function',
    entries: [named('a', 'TypeError: x is not iterable')],
    expected: [],
  },
  {
    name: 'an AssertionError that mentions a function',
    entries: [named('a', 'AssertionError: foo is not a function')],
    expected: [],
  },
  {
    name: 'only cannot_run among the reasons',
    entries: [reasoned('g', 'guards_base'), reasoned('c', 'cannot_run'), reasoned('r', 'refactor')],
    expected: [`- c: ${CANNOT_RUN_NOTICE}`],
  },
  {
    name: 'notices in entry order',
    entries: [reasoned('c', 'cannot_run'), named('a', 'TypeError: q is not a function')],
    expected: [`- c: ${CANNOT_RUN_NOTICE}`, `- a: ${TYPEERROR_NOTICE}`],
  },
]

describe('noticesOf', () => {
  it.each(NOTICE_ROWS)('$name', ({ entries, expected }) => {
    expect(noticesOf(entries)).toEqual(expected)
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

interface RenderRow {
  name: string
  stub: NonNullable<Extract<BuildEntry, { way: 'before_code' | 'against_base' }>['stubs']>[number]
  line: string
}
const RENDER_ROWS: RenderRow[] = [
  {
    name: 'stubbed',
    stub: { file: 'a.ts', name: 'add', kept: 'stubbed' },
    line: '  - stubbed: a.ts add',
  },
  { name: 'whole', stub: { file: 'a.ts', kept: 'whole' }, line: '  - whole: a.ts' },
  {
    name: 'partial',
    stub: { file: 'a.ts', name: 'add', kept: 'partial', removed: 'the wake-up lines' },
    line: '  - partial: a.ts add (removed: the wake-up lines)',
  },
  {
    name: 'partial with a pipe and a newline',
    stub: { file: 'a.ts', kept: 'partial', removed: 'a|b\nc' },
    line: '  - partial: a.ts (removed: a\\|b c)',
  },
]
describe('renderBuildReport', () => {
  it.each(RENDER_ROWS)('renders a $name stub', ({ stub, line }) => {
    const md = renderBuildReport([
      { name: 't', command: 'c', way: 'before_code', failing_line: 'f', stubs: [stub] },
    ])
    expect(md.split('\n')).toContain(line)
  })
})
