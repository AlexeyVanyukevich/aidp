import { describe, expect, it } from 'vitest'
import {
  stoppedBuildBlock,
  unchangedBuildReason,
  verifyFailedReason,
} from '../../src/failure-reason.js'

type Criteria = { id: string; status: string }[]
const dropped = (n: number) => Array.from({ length: n }, () => ({ status: 'dropped' as const }))
const fails = (n: number): Criteria =>
  Array.from({ length: n }, (_, i) => ({ id: `AC${i + 1}`, status: 'fail' }))

const ROWS: {
  name: string
  attempt: number
  runs: number
  criteria: Criteria
  notes?: { status: string }[]
  text: string
}[] = [
  {
    name: 'AC8: criteria and one dropped point',
    attempt: 3,
    runs: 1,
    criteria: fails(2),
    notes: [{ status: 'kept' }, ...dropped(1)],
    text: 'verify failed on attempt 3, after 1 Verify run: AC1, AC2; 1 note point dropped',
  },
  {
    name: 'AC8: criteria and three dropped points',
    attempt: 3,
    runs: 2,
    criteria: fails(1),
    notes: dropped(3),
    text: 'verify failed on attempt 3, after 2 Verify runs: AC1; 3 note points dropped',
  },
  {
    name: 'AC8: one dropped point alone',
    attempt: 3,
    runs: 1,
    criteria: [{ id: 'AC1', status: 'pass' }],
    notes: dropped(1),
    text: 'verify failed on attempt 3, after 1 Verify run: 1 note point dropped',
  },
  {
    name: 'AC8: two dropped points alone',
    attempt: 2,
    runs: 2,
    criteria: [],
    notes: [{ status: 'owner' }, ...dropped(2)],
    text: 'verify failed on attempt 2, after 2 Verify runs: 2 note points dropped',
  },
  {
    name: 'AC8: notes with nothing dropped keep the text as today',
    attempt: 3,
    runs: 1,
    criteria: fails(1),
    notes: [{ status: 'kept' }, { status: 'owner' }],
    text: 'verify failed on attempt 3, after 1 Verify run: AC1',
  },
  {
    name: 'one Verify run',
    attempt: 3,
    runs: 1,
    criteria: fails(1),
    text: 'verify failed on attempt 3, after 1 Verify run: AC1',
  },
  {
    name: 'two runs',
    attempt: 4,
    runs: 2,
    criteria: fails(2),
    text: 'verify failed on attempt 4, after 2 Verify runs: AC1, AC2',
  },
  {
    name: 'report order, pass and owner left out',
    attempt: 3,
    runs: 3,
    criteria: [
      { id: 'AC5', status: 'fail' },
      { id: 'AC2', status: 'pass' },
      { id: 'AC1', status: 'owner' },
      { id: 'AC3', status: 'fail' },
    ],
    text: 'verify failed on attempt 3, after 3 Verify runs: AC5, AC3',
  },
  {
    name: '25 failed ids',
    attempt: 4,
    runs: 2,
    criteria: fails(25),
    text: `verify failed on attempt 4, after 2 Verify runs: ${fails(20)
      .map((c) => c.id)
      .join(', ')}, and 5 more`,
  },
]

describe('verifyFailedReason', () => {
  it.each(ROWS)('$name', ({ attempt, runs, criteria, notes, text }) => {
    expect(verifyFailedReason(attempt, runs, criteria, notes)).toBe(text)
  })
})

const AC13: Criteria = [{ id: 'AC13', status: 'fail' }]
const BASE_TEXT = 'verify failed on attempt 1, after 1 Verify run: AC13'

const UNCHANGED_ROWS: {
  name: string
  buildAttempt: number
  runs: number
  criteria: Criteria
  notes?: { status: string }[]
  summary: string
  text: string
}[] = [
  {
    name: 'the summary follows the failed criteria',
    buildAttempt: 2,
    runs: 1,
    criteria: AC13,
    summary: "AC13 depends on the runner's running code",
    text: `${BASE_TEXT}; the build on attempt 2 changed nothing: AC13 depends on the runner's running code`,
  },
  {
    name: 'a dropped note',
    buildAttempt: 2,
    runs: 1,
    criteria: AC13,
    notes: dropped(1),
    summary: 'nothing to do',
    text: `${BASE_TEXT}; 1 note point dropped; the build on attempt 2 changed nothing: nothing to do`,
  },
  {
    name: 'an empty summary',
    buildAttempt: 2,
    runs: 1,
    criteria: AC13,
    summary: '',
    text: `${BASE_TEXT}; the build on attempt 2 changed nothing and gave no summary`,
  },
  {
    name: 'a summary over 1,000 characters is cut at 1,000',
    buildAttempt: 2,
    runs: 1,
    criteria: AC13,
    summary: 'x'.repeat(1200),
    text: `${BASE_TEXT}; the build on attempt 2 changed nothing: ${'x'.repeat(1000)}`,
  },
  {
    name: 'two Verify runs',
    buildAttempt: 3,
    runs: 2,
    criteria: AC13,
    summary: 'no code edit can meet it',
    text: 'verify failed on attempt 2, after 2 Verify runs: AC13; the build on attempt 3 changed nothing: no code edit can meet it',
  },
]

describe('unchangedBuildReason', () => {
  it.each(UNCHANGED_ROWS)('$name', ({ buildAttempt, runs, criteria, notes, summary, text }) => {
    expect(unchangedBuildReason(buildAttempt, runs, criteria, summary, notes)).toBe(text)
  })
})

const STOP_ROWS: {
  name: string
  check: string
  result: string
  why: string
  command: string
}[] = [
  {
    name: 'a short check',
    check: 'the gate',
    result: 'it failed',
    why: 'the spec says stop',
    command: 'the Build stopped at its spec’s gate: the gate',
  },
  {
    name: 'a long check',
    check: 'c'.repeat(400),
    result: 'it failed',
    why: 'the spec says stop',
    command: `the Build stopped at its spec’s gate: ${'c'.repeat(200)}`,
  },
  {
    name: 'a multi-line result',
    check: 'the gate',
    result: 'line one\nline two',
    why: 'because\nof it',
    command: 'the Build stopped at its spec’s gate: the gate',
  },
]
describe('stoppedBuildBlock', () => {
  it.each(STOP_ROWS)('AC7: $name', ({ check, result, why, command }) => {
    expect(stoppedBuildBlock({ check, result, why })).toEqual({
      command,
      output: `Result: ${result}\nWhy the build stops: ${why}\nResume runs Build again, once what the check needs has changed.`,
    })
  })
})
