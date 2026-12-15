import { describe, expect, it } from 'vitest'
import { buildReportGroups } from '../../src/card/buildReports'
import type { ArtifactView, PhaseView } from '../../src/types'

const phase = (id: string, attempt: number, name = 'build'): PhaseView => ({
  id,
  name,
  attempt,
  agent: 'a',
  model: 'm',
  status: 'succeeded',
  summary_md: null,
  started_at: '2026-12-01T10:00:00Z',
  ended_at: null,
  interrupted: false,
})
const artifact = (
  id: string,
  phaseId: string | null,
  data: unknown,
  kind: ArtifactView['kind'] = 'build_report',
): ArtifactView => ({
  id,
  kind,
  phase_id: phaseId,
  body_md: '',
  uri: null,
  data,
  copied_from_run: null,
})
const fail = (name: string, line = 'l') => ({
  name,
  command: 'c',
  way: 'before_code',
  failing_line: line,
})
const reason = (name: string) => ({ name, reason: 'guards_base', why: 'w' })
const base = (criterion: string, runs = 1) => ({
  criterion,
  command: 'c',
  base_commit: 'abc1234',
  runs,
  passed: 0,
  failed: runs,
  quoted_lines: ['q'],
})

interface Row {
  name: string
  phases: PhaseView[]
  artifacts: ArtifactView[]
  expected: { attempt: number; tests: string[]; base_runs: string[] }[]
}

const FOLD: Row[] = [
  {
    name: 'a later same-name test and same-criterion base run replace the earlier',
    phases: [phase('p1', 1)],
    artifacts: [
      artifact('a1', 'p1', { tests: [fail('X', 'old'), fail('Y')], base_runs: [base('AC1', 1)] }),
      artifact('a2', 'p1', { tests: [fail('X', 'new')], base_runs: [base('AC1', 3)] }),
    ],
    expected: [{ attempt: 1, tests: ['Y', 'X:new'], base_runs: ['AC1:3'] }],
  },
  {
    name: 'two phases of attempt 1 fold into one group',
    phases: [phase('p1', 1), phase('p2', 1)],
    artifacts: [
      artifact('a1', 'p1', { tests: [fail('A')], base_runs: [] }),
      artifact('a2', 'p2', { tests: [fail('B')], base_runs: [base('AC2')] }),
    ],
    expected: [{ attempt: 1, tests: ['A', 'B'], base_runs: ['AC2:1'] }],
  },
  {
    name: 'two attempt-1 phases both saving X keep the later phase entry in the later position',
    phases: [phase('p1', 1), phase('p2', 1)],
    artifacts: [
      artifact('a1', 'p1', { tests: [fail('X', 'first'), fail('Z')], base_runs: [base('AC1', 1)] }),
      artifact('a2', 'p2', { tests: [fail('X', 'second')], base_runs: [base('AC1', 2)] }),
    ],
    expected: [{ attempt: 1, tests: ['Z', 'X:second'], base_runs: ['AC1:2'] }],
  },
  {
    name: 'phases are folded in the order of their first saved artifact, not the phases list',
    phases: [phase('p1', 1), phase('p2', 1)],
    artifacts: [
      artifact('a1', 'p2', { tests: [fail('X', 'from p2')], base_runs: [] }),
      artifact('a2', 'p1', { tests: [fail('X', 'from p1')], base_runs: [] }),
    ],
    expected: [{ attempt: 1, tests: ['X:from p1'], base_runs: [] }],
  },
  {
    name: 'attempts 2 and 1 come back in the order 1, 2',
    phases: [phase('p2', 2), phase('p1', 1)],
    artifacts: [
      artifact('a1', 'p2', { tests: [fail('B')], base_runs: [] }),
      artifact('a2', 'p1', { tests: [fail('A')], base_runs: [] }),
    ],
    expected: [
      { attempt: 1, tests: ['A'], base_runs: [] },
      { attempt: 2, tests: ['B'], base_runs: [] },
    ],
  },
  {
    name: 'an unknown phase, another kind and an empty group add nothing',
    phases: [phase('p1', 1), phase('p2', 2)],
    artifacts: [
      artifact('a1', 'nope', { tests: [fail('A')], base_runs: [] }),
      artifact('a2', null, { tests: [fail('A')], base_runs: [] }),
      artifact('a3', 'p1', { tests: [fail('A')], base_runs: [] }, 'verify_report'),
      artifact('a4', 'p2', { tests: [], base_runs: [] }),
    ],
    expected: [],
  },
  {
    name: 'data with only tests gives an empty base_runs',
    phases: [phase('p1', 1)],
    artifacts: [artifact('a1', 'p1', { tests: [reason('R')] })],
    expected: [{ attempt: 1, tests: ['R'], base_runs: [] }],
  },
]

const summarize = (groups: ReturnType<typeof buildReportGroups>) =>
  groups.map((g) => ({
    attempt: g.attempt,
    tests: g.tests.map((t) => ('failing_line' in t ? `${t.name}:${t.failing_line}` : t.name)),
    base_runs: g.base_runs.map((b) => `${b.criterion}:${b.runs}`),
  }))

describe('buildReportGroups fold', () => {
  it.each(FOLD)('$name', ({ phases, artifacts, expected }) => {
    const got = summarize(buildReportGroups(phases, artifacts)).map((g) => ({
      ...g,
      tests: g.tests.map((t) => t.replace(/:l$/, '')),
    }))
    expect(got).toEqual(expected)
  })
})

interface Malformed {
  name: string
  data: unknown
  tests: string[]
  base_runs: string[]
}
const MALFORMED: Malformed[] = [
  {
    name: 'a failing run with an unknown way',
    data: { tests: [{ ...fail('bad'), way: 'sideways' }, fail('good')], base_runs: [] },
    tests: ['good'],
    base_runs: [],
  },
  {
    name: 'a reason with an unknown reason',
    data: { tests: [{ ...reason('bad'), reason: 'because' }, reason('good')], base_runs: [] },
    tests: ['good'],
    base_runs: [],
  },
  {
    name: 'a base run whose runs is a string',
    data: { tests: [], base_runs: [{ ...base('bad'), runs: '3' }, base('good')] },
    tests: [],
    base_runs: ['good'],
  },
  {
    name: 'a stub with kept maybe',
    data: {
      tests: [
        {
          ...fail('good'),
          stubs: [
            { file: 'a.ts', kept: 'maybe' },
            { file: 'b.ts', kept: 'whole', name: 'n' },
          ],
        },
      ],
    },
    tests: ['good'],
    base_runs: [],
  },
  { name: 'data null', data: null, tests: [], base_runs: [] },
  { name: 'data a string', data: 'text', tests: [], base_runs: [] },
]

interface StubRow {
  name: string
  stub: Record<string, unknown>
  /** What stubOf keeps, or undefined when it drops the stub. */
  kept?: Record<string, unknown>
}
const STUB_ROWS: StubRow[] = [
  {
    name: 'stubbed',
    stub: { file: 'src/a.ts', name: 'add', kept: 'stubbed' },
    kept: { file: 'src/a.ts', name: 'add', kept: 'stubbed' },
  },
  {
    name: 'whole',
    stub: { file: 'src/a.ts', kept: 'whole' },
    kept: { file: 'src/a.ts', kept: 'whole' },
  },
  {
    name: 'partial with removed',
    stub: { file: 'src/a.ts', name: 'add', kept: 'partial', removed: 'the wake-up lines' },
    kept: { file: 'src/a.ts', name: 'add', kept: 'partial', removed: 'the wake-up lines' },
  },
  { name: 'partial without removed', stub: { file: 'src/a.ts', kept: 'partial' } },
  {
    name: 'partial with a numeric removed',
    stub: { file: 'src/a.ts', kept: 'partial', removed: 1 },
  },
  { name: 'an unknown kept', stub: { file: 'src/a.ts', kept: 'maybe' } },
]

describe('buildReportGroups malformed entries', () => {
  it.each(MALFORMED)('$name', ({ data, tests, base_runs }) => {
    const groups = buildReportGroups(
      [phase('p1', 1)],
      [artifact('a0', 'p1', { tests: [fail('keep')], base_runs: [] }), artifact('a1', 'p1', data)],
    )
    const g = groups[0]
    expect(g?.tests.map((t) => t.name).filter((n) => n !== 'keep')).toEqual(tests)
    expect(g?.base_runs.map((b) => b.criterion)).toEqual(base_runs)
  })

  it('keeps a stub with a valid kept and drops the malformed one', () => {
    const g = buildReportGroups([phase('p1', 1)], [artifact('a1', 'p1', MALFORMED[3]!.data)])[0]
    const t = g?.tests[0]
    expect(t && 'stubs' in t ? t.stubs : undefined).toEqual([
      { file: 'b.ts', kept: 'whole', name: 'n' },
    ])
  })

  it.each(STUB_ROWS)('stubOf: $name', ({ stub, kept }) => {
    const g = buildReportGroups(
      [phase('p1', 1)],
      [artifact('a1', 'p1', { tests: [{ ...fail('t'), stubs: [stub] }] })],
    )[0]
    const t = g?.tests[0]
    expect(t && 'stubs' in t ? t.stubs : undefined).toEqual(kept === undefined ? [] : [kept])
  })

  it('counts changed_assertions only when true', () => {
    const g = buildReportGroups(
      [phase('p1', 1)],
      [
        artifact('a1', 'p1', {
          tests: [
            { ...fail('t'), changed_assertions: true },
            { ...fail('f'), changed_assertions: 'yes' },
          ],
        }),
      ],
    )[0]
    expect(g?.tests.map((t) => t.changed_assertions)).toEqual([true, false])
  })
})
