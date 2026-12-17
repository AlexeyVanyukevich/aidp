import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  checkProofs,
  foldSavedTests,
  type ProofEntry,
  type SavedTests,
} from '../../src/modules/mcp/proof-check.js'

const failing = (name: string) => ({
  name,
  command: 'c',
  way: 'before_code' as const,
  failing_line: 'x',
})
const reason = (name: string, why: 'guards_base' | 'refactor' | 'cannot_run') => ({
  name,
  reason: why,
  why: 'because',
})
const save = (
  phaseId: string,
  attempt: number,
  tests: SavedTests['tests'],
  run = 2,
): SavedTests => ({ run, phaseId, attempt, tests })

const CRITERIA = [
  { id: 'AC1', requirements: ['R1'], text: 'a' },
  { id: 'AC2', requirements: ['R1'], text: 'b' },
]
const entry = (test: string, over: Partial<ProofEntry> = {}): ProofEntry => ({
  criterion: 'AC1',
  test,
  proof: 'entry',
  build_attempt: 1,
  ...over,
})

interface Row {
  name: string
  saves: SavedTests[]
  proofs: ProofEntry[]
  verdicts?: ['pass' | 'fail' | 'owner', 'pass' | 'fail' | 'owner']
  expected: string[]
}

const ROWS: Row[] = [
  {
    name: 'a failing run in the attempt',
    saves: [save('p1', 1, [failing('t > a')])],
    proofs: [entry('t > a')],
    expected: [],
  },
  {
    name: 'a guards_base reason',
    saves: [save('p1', 1, [reason('t > a', 'guards_base')])],
    proofs: [entry('t > a')],
    expected: [],
  },
  {
    name: 'a refactor reason',
    saves: [save('p1', 1, [reason('t > a', 'refactor')])],
    proofs: [entry('t > a')],
    expected: [],
  },
  {
    name: 'a test no saved entry has',
    saves: [save('p1', 1, [failing('t > a')])],
    proofs: [entry('t > other')],
    expected: ['proof_not_saved'],
  },
  {
    name: 'an attempt that holds no entry of the name',
    saves: [save('p1', 2, [failing('t > a')])],
    proofs: [entry('t > a', { build_attempt: 1 })],
    expected: ['proof_not_saved'],
  },
  {
    name: 'the attempt that holds the entry',
    saves: [save('p1', 2, [failing('t > a')])],
    proofs: [entry('t > a', { build_attempt: 2 })],
    expected: [],
  },
  {
    name: 'a cannot_run entry',
    saves: [save('p1', 1, [reason('t > a', 'cannot_run')])],
    proofs: [entry('t > a')],
    expected: ['proof_is_cannot_run'],
  },
  {
    name: 'a test replaced within a phase by cannot_run',
    saves: [save('p1', 1, [failing('t > a')]), save('p1', 1, [reason('t > a', 'cannot_run')])],
    proofs: [entry('t > a')],
    expected: ['proof_is_cannot_run'],
  },
  {
    name: 'a test replaced within a phase by a failing run',
    saves: [save('p1', 1, [reason('t > a', 'cannot_run')]), save('p1', 1, [failing('t > a')])],
    proofs: [entry('t > a')],
    expected: [],
  },
  {
    name: 'a test saved in two phases of one attempt, found in the first',
    saves: [save('p1', 1, [failing('t > a')]), save('p2', 1, [failing('t > b')])],
    proofs: [entry('t > a')],
    expected: [],
  },
  {
    name: 'a test saved in two phases of one attempt, found in the second',
    saves: [save('p1', 1, [failing('t > a')]), save('p2', 1, [failing('t > b')])],
    proofs: [entry('t > b')],
    expected: [],
  },
  {
    name: 'a name copied as the handoff escapes it',
    saves: [save('p1', 1, [failing('t > "a" & <b>')])],
    proofs: [entry('t &gt; &quot;a&quot; &amp; &lt;b&gt;')],
    expected: [],
  },
  {
    name: 'a name with surrounding spaces',
    saves: [save('p1', 1, [failing('t > a')])],
    proofs: [entry('  t > a ')],
    expected: [],
  },
  {
    name: 'an unknown criterion',
    saves: [save('p1', 1, [failing('t > a')])],
    proofs: [entry('t > a', { criterion: 'AC9' })],
    expected: ['unknown_proof_criterion'],
  },
  {
    name: 'none on a passed criterion',
    saves: [],
    proofs: [{ criterion: 'AC1', test: 't > a', proof: 'none' }],
    verdicts: ['pass', 'pass'],
    expected: ['pass_with_unproved_test'],
  },
  {
    name: 'none on an owner criterion',
    saves: [],
    proofs: [{ criterion: 'AC2', test: 't > a', proof: 'none' }],
    verdicts: ['pass', 'owner'],
    expected: ['pass_with_unproved_test'],
  },
  {
    name: 'none on a failed criterion',
    saves: [],
    proofs: [{ criterion: 'AC1', test: 't > a', proof: 'none' }],
    verdicts: ['fail', 'pass'],
    expected: [],
  },
  {
    name: 'an earlier run of the task',
    saves: [save('p1', 1, [failing('t > a')], 1)],
    proofs: [entry('t > a', { run: 1 })],
    expected: [],
  },
  {
    name: 'a run equal to this run',
    saves: [save('p1', 1, [failing('t > a')], 2)],
    proofs: [entry('t > a', { run: 2 })],
    expected: ['proof_not_saved'],
  },
  {
    name: 'a run above this run',
    saves: [save('p1', 1, [failing('t > a')], 3)],
    proofs: [entry('t > a', { run: 3 })],
    expected: ['proof_not_saved'],
  },
]

describe('checkProofs after foldSavedTests', () => {
  it.each(ROWS)('$name', ({ saves, proofs, verdicts, expected }) => {
    const [a, b] = verdicts ?? ['pass', 'pass']
    const report = {
      summary: 's',
      criteria: [
        { id: 'AC1', status: a, evidence: 'x' },
        { id: 'AC2', status: b, evidence: 'x' },
      ],
      proofs,
    }
    const findings = checkProofs(report, CRITERIA, foldSavedTests(saves), 2, true)
    expect(findings.map((f) => f.code)).toEqual(expected)
  })

  it('names the criterion and the first unproved test', () => {
    const report = {
      summary: 's',
      criteria: [{ id: 'AC1', status: 'pass' as const, evidence: 'x' }],
      proofs: [
        { criterion: 'AC1', test: 't > first', proof: 'none' as const },
        { criterion: 'AC1', test: 't > second', proof: 'none' as const },
      ],
    }
    expect(checkProofs(report, CRITERIA, foldSavedTests([]), 2, true)).toEqual([
      { code: 'pass_with_unproved_test', id: 'AC1 t > first' },
    ])
  })

  it.each([
    ['required and absent', true, undefined, ['missing_proofs']],
    ['required and empty', true, [], []],
    ['not required and absent', false, undefined, []],
  ] as const)('%s', (_name, required, proofs, expected) => {
    const report = {
      summary: 's',
      criteria: [{ id: 'AC1', status: 'pass' as const, evidence: 'x' }],
      ...(proofs === undefined ? {} : { proofs: [...proofs] }),
    }
    const findings = checkProofs(report, CRITERIA, foldSavedTests([]), 2, required)
    expect(findings.map((f) => f.code)).toEqual(expected)
  })
})

describe('the pure module', () => {
  it('imports nothing from db/', () => {
    const source = readFileSync(
      new URL('../../src/modules/mcp/proof-check.ts', import.meta.url),
      'utf8',
    )
    expect(source).not.toContain('db/')
  })
})
