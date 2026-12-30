import { describe, expect, it } from 'vitest'
import { buildAnswers, type BuildApprovalRecord } from '../../src/modules/tasks/build-answers.js'

const at = (n: number) => new Date(2026, 5, 1, 0, 0, n)
const record = (over: Partial<BuildApprovalRecord> & { id: string }): BuildApprovalRecord => ({
  runNumber: 1,
  specVersion: 1,
  kind: 'out_of_plan',
  question: 'q',
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'refuse', label: 'Refuse' },
  ],
  files: ['a.ts', 'b/'],
  questions: null,
  answer: { option_id: 'allow', text: '  fine  ' },
  answeredAt: at(1),
  ...over,
})
const batch = (id: string) => ({
  id,
  question: `Q ${id}`,
  options: [{ id: 'x', label: 'Xs', impact: 'cheap' }],
  recommendation: null,
  context_md: null,
})

interface Case {
  name: string
  records: BuildApprovalRecord[]
  expected: { kind: string; decision: string; request: string; text: string }[]
}
const CASES: Case[] = [
  {
    name: 'out_of_plan allow: files comma-separated, trimmed words',
    records: [record({ id: 'a' })],
    expected: [{ kind: 'out_of_plan', decision: 'allow', request: 'a.ts, b/', text: 'fine' }],
  },
  {
    name: 'out_of_plan allow with no words is kept',
    records: [record({ id: 'a', answer: { option_id: 'allow' } })],
    expected: [{ kind: 'out_of_plan', decision: 'allow', request: 'a.ts, b/', text: '' }],
  },
  {
    name: 'out_of_plan refuse',
    records: [record({ id: 'a', answer: { option_id: 'refuse', text: 'no' } })],
    expected: [{ kind: 'out_of_plan', decision: 'refuse', request: 'a.ts, b/', text: 'no' }],
  },
  {
    name: 'out_of_plan answered in words alone is none',
    records: [record({ id: 'a', answer: { text: 'maybe' } })],
    expected: [{ kind: 'out_of_plan', decision: 'none', request: 'a.ts, b/', text: 'maybe' }],
  },
  {
    name: 'migration allow',
    records: [
      record({ id: 'a', kind: 'migration', files: ['m.ts'], answer: { option_id: 'allow' } }),
    ],
    expected: [{ kind: 'migration', decision: 'allow', request: 'm.ts', text: '' }],
  },
  {
    name: 'question: option label with impact, then the words, blank line between',
    records: [
      record({
        id: 'a',
        kind: 'question',
        question: 'Which?',
        files: null,
        options: [{ id: 'x', label: 'Xs', impact: 'cheap' }],
        answer: { option_id: 'x', text: ' because ' },
      }),
    ],
    expected: [
      { kind: 'question', decision: 'answered', request: 'Which?', text: 'Xs — cheap\n\nbecause' },
    ],
  },
  {
    name: 'questions: numbered lines, one with neither option nor words',
    records: [
      record({
        id: 'a',
        kind: 'questions',
        files: null,
        questions: [batch('q1'), batch('q2')],
        answer: { answers: [{ question_id: 'q1', option_id: 'x', text: 'why' }] },
      }),
    ],
    expected: [
      {
        kind: 'questions',
        decision: 'answered',
        request: '1. Q q1\n2. Q q2',
        text: '1. Xs — cheap\n\nwhy\n2. (no answer)',
      },
    ],
  },
  {
    name: 'oldest answered first, ties by approval id',
    records: [
      record({ id: 'c', answeredAt: at(5), answer: { text: 'c' } }),
      record({ id: 'b', answeredAt: at(1), answer: { text: 'b' } }),
      record({ id: 'a', answeredAt: at(1), answer: { text: 'a' } }),
    ],
    expected: ['a', 'b', 'c'].map((t) => ({
      kind: 'out_of_plan',
      decision: 'none',
      request: 'a.ts, b/',
      text: t,
    })),
  },
]

describe('buildAnswers', () => {
  it.each(CASES)('$name', ({ records, expected }) => {
    const found = buildAnswers(records).map(({ kind, decision, request, text }) => ({
      kind,
      decision,
      request,
      text,
    }))
    expect(found).toEqual(expected)
  })

  it('carries the run and its spec version', () => {
    expect(buildAnswers([record({ id: 'a', runNumber: 4, specVersion: 2 })])[0]).toMatchObject({
      run: 4,
      specVersion: 2,
    })
  })
})
