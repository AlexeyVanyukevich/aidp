import { describe, expect, it } from 'vitest'
import { foldBuildReports, type SavedBuildReport } from '../../src/build-reports.js'

const fail = (name: string, command = 'c') => ({
  name,
  command,
  way: 'before_code' as const,
  failing_line: 'l',
})
const run = (criterion: string, command = 'c') => ({
  criterion,
  command,
  base_commit: 'abc1234',
  runs: 2,
  passed: 2,
  failed: 0,
  quoted_lines: ['2 runs, 2 passed, 0 failed'],
})
const save = (phase: string, attempt: number, ...names: string[]): SavedBuildReport => ({
  phaseId: phase,
  attempt,
  tests: names.map((n) => fail(n)),
  base_runs: [],
})

const ROWS: {
  name: string
  saves: SavedBuildReport[]
  expected: { attempt: number; tests: unknown[]; base_runs: unknown[]; legacy?: true }[]
}[] = [
  {
    name: 'two saves in one phase, the later entry replacing the earlier',
    saves: [
      { phaseId: 'p1', attempt: 1, tests: [fail('a', 'old'), fail('b')], base_runs: [] },
      { phaseId: 'p1', attempt: 1, tests: [fail('a', 'new')], base_runs: [] },
    ],
    expected: [{ attempt: 1, tests: [fail('b'), fail('a', 'new')], base_runs: [] }],
  },
  {
    name: 'two phases at attempts 1 and 2, kept apart and ordered by attempt',
    saves: [save('p2', 2, 'b'), save('p1', 1, 'a')],
    expected: [
      { attempt: 1, tests: [fail('a')], base_runs: [] },
      { attempt: 2, tests: [fail('b')], base_runs: [] },
    ],
  },
  {
    name: 'an entry of attempt 1 not replaced by attempt 2’s entry for the same name',
    saves: [
      { phaseId: 'p1', attempt: 1, tests: [fail('a', 'one')], base_runs: [] },
      { phaseId: 'p2', attempt: 2, tests: [fail('a', 'two')], base_runs: [] },
    ],
    expected: [
      { attempt: 1, tests: [fail('a', 'one')], base_runs: [] },
      { attempt: 2, tests: [fail('a', 'two')], base_runs: [] },
    ],
  },
  {
    name: 'two phases sharing an attempt, folded together',
    saves: [save('p1', 1, 'a', 'b'), save('p3', 1, 'b')],
    expected: [{ attempt: 1, tests: [fail('a'), fail('b')], base_runs: [] }],
  },
  {
    name: 'two saves in one phase, the later base run for a criterion replacing the earlier',
    saves: [
      { phaseId: 'p1', attempt: 1, tests: [], base_runs: [run('AC1', 'old'), run('AC2')] },
      { phaseId: 'p1', attempt: 1, tests: [], base_runs: [run('AC1', 'new')] },
    ],
    expected: [{ attempt: 1, tests: [], base_runs: [run('AC2'), run('AC1', 'new')] }],
  },
  {
    name: 'base runs of two attempts kept apart and ordered by attempt',
    saves: [
      { phaseId: 'p2', attempt: 2, tests: [], base_runs: [run('AC1', 'two')] },
      { phaseId: 'p1', attempt: 1, tests: [], base_runs: [run('AC1', 'one')] },
    ],
    expected: [
      { attempt: 1, tests: [], base_runs: [run('AC1', 'one')] },
      { attempt: 2, tests: [], base_runs: [run('AC1', 'two')] },
    ],
  },
  {
    name: 'an artifact whose data holds only tests, as saved before base runs, marked legacy',
    saves: [{ phaseId: 'p1', attempt: 1, tests: [fail('a')] }],
    expected: [{ attempt: 1, tests: [fail('a')], base_runs: [], legacy: true }],
  },
  {
    name: 'an attempt with one save from before base runs and one after, marked legacy',
    saves: [
      { phaseId: 'p1', attempt: 1, tests: [fail('a')] },
      { phaseId: 'p1', attempt: 1, tests: [], base_runs: [run('AC1')] },
      save('p2', 2, 'b'),
    ],
    expected: [
      { attempt: 1, tests: [fail('a')], base_runs: [run('AC1')], legacy: true },
      { attempt: 2, tests: [fail('b')], base_runs: [] },
    ],
  },
  { name: 'no saves', saves: [], expected: [] },
]

describe('foldBuildReports', () => {
  it.each(ROWS)('$name', ({ saves, expected }) => {
    expect(foldBuildReports(saves)).toStrictEqual(expected)
  })
})
