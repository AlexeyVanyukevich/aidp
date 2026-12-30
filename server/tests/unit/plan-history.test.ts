import { describe, expect, it } from 'vitest'
import {
  acceptedPlanOf,
  isAccepted,
  planAnswers,
  answersOn,
  planNote,
  planRevisions,
  planToKeep,
  previousPlans,
  type PlanApprovalRecord,
  type PlanRecord,
} from '../../src/modules/tasks/plan-history.js'

let clock = 0
const plan = (over: Partial<PlanRecord> & { id: string }): PlanRecord => ({
  runId: 'r1',
  runNumber: 1,
  specVersion: 1,
  createdAt: new Date(2026, 0, 1, 0, 0, (clock += 1)),
  bodyMd: `body ${over.id}`,
  confidence: 'medium',
  copiedFromRun: null,
  ...over,
})
let approvalSeq = 0
const approve = (runId: string, contextMd: string, optionId: string | null = 'approve') =>
  ({
    id: `a${(approvalSeq += 1)}`,
    runId,
    runNumber: 1,
    specVersion: 1,
    contextMd,
    optionId,
    answerText: null,
    answeredAt: new Date(2026, 0, 1),
  }) satisfies PlanApprovalRecord

interface KeepCase {
  name: string
  plans: PlanRecord[]
  approvals: PlanApprovalRecord[]
  version: number
  keep: string | null
}
const KEEP: KeepCase[] = [
  {
    name: 'AC1: an approved medium plan, no build ever started',
    plans: [plan({ id: 'a' })],
    approvals: [approve('r1', 'body a')],
    version: 1,
    keep: 'a',
  },
  {
    name: 'AC2: run 1 high plan beats run 2 unapproved medium plan',
    plans: [plan({ id: 'a', confidence: 'high' }), plan({ id: 'b', runId: 'r2', runNumber: 2 })],
    approvals: [],
    version: 1,
    keep: 'a',
  },
  {
    name: 'AC3: nothing approved and nothing high',
    plans: [plan({ id: 'a' }), plan({ id: 'b', confidence: 'low', runId: 'r2', runNumber: 2 })],
    approvals: [],
    version: 1,
    keep: null,
  },
  {
    name: 'a phase with two plans: only the one the approval showed is accepted',
    plans: [plan({ id: 'a' }), plan({ id: 'b' })],
    approvals: [approve('r1', 'body a')],
    version: 1,
    keep: 'a',
  },
  {
    name: 'an approval that was answered with words approves nothing',
    plans: [plan({ id: 'a' })],
    approvals: [approve('r1', 'body a', null)],
    version: 1,
    keep: null,
  },
  {
    name: 'an approval of another run approves nothing',
    plans: [plan({ id: 'a' })],
    approvals: [approve('r2', 'body a')],
    version: 1,
    keep: null,
  },
  {
    name: 'a plan of another spec version is not kept',
    plans: [plan({ id: 'a', confidence: 'high', specVersion: 1 })],
    approvals: [],
    version: 2,
    keep: null,
  },
  {
    name: 'a copied plan is accepted',
    plans: [plan({ id: 'a', copiedFromRun: 1 })],
    approvals: [],
    version: 1,
    keep: 'a',
  },
]

describe('planToKeep', () => {
  it.each(KEEP)('$name', ({ plans, approvals, version, keep }) => {
    expect(planToKeep(plans, approvals, version)?.id ?? null).toBe(keep)
  })
})

describe('planToKeep, across versions', () => {
  it('AIDP-55: an accepted plan on v1 is not kept for v2', () => {
    expect(planToKeep([plan({ id: 'a', confidence: 'high' })], [], 2)).toBeUndefined()
  })
})

describe('isAccepted', () => {
  it('accepts a high plan', () => {
    expect(isAccepted(plan({ id: 'a', confidence: 'high' }), [])).toBe(true)
  })
})

interface PrevCase {
  name: string
  plans: PlanRecord[]
  approvals: PlanApprovalRecord[]
  exclude: string | undefined
  expected: [string, boolean][]
}
const PREV: PrevCase[] = [
  {
    name: 'AC9: the newest plan, approved',
    plans: [plan({ id: 'a' })],
    approvals: [approve('r1', 'body a')],
    exclude: undefined,
    expected: [['a', true]],
  },
  {
    name: 'AC10: an unapproved newest plan and an older accepted one',
    plans: [plan({ id: 'a', confidence: 'high' }), plan({ id: 'b', runId: 'r2', runNumber: 2 })],
    approvals: [],
    exclude: undefined,
    expected: [
      ['b', false],
      ['a', true],
    ],
  },
  {
    name: 'AC11: no plans',
    plans: [],
    approvals: [],
    exclude: undefined,
    expected: [],
  },
  {
    name: 'the current run own plans are left out',
    plans: [plan({ id: 'a', confidence: 'high' }), plan({ id: 'b', runId: 'r2', runNumber: 2 })],
    approvals: [],
    exclude: 'r2',
    expected: [['a', true]],
  },
  {
    name: 'only plans without an accepted one: just the newest',
    plans: [plan({ id: 'a' }), plan({ id: 'b', runId: 'r2', runNumber: 2 })],
    approvals: [],
    exclude: undefined,
    expected: [['b', false]],
  },
]

describe('previousPlans', () => {
  interface AcrossCase {
    name: string
    plans: PlanRecord[]
    version: number
    expected: [string, number, boolean][]
  }
  const ACROSS: AcrossCase[] = [
    {
      name: 'AIDP-55: plans on v1 only, asked for a v2 run: both v1 plans, the newer first',
      plans: [plan({ id: 'a', confidence: 'high' }), plan({ id: 'b', runId: 'r2', runNumber: 2 })],
      version: 2,
      expected: [
        ['b', 1, false],
        ['a', 1, true],
      ],
    },
    {
      name: 'AIDP-55: an earlier run saved a plan on v2: only v2 plans',
      plans: [
        plan({ id: 'a', confidence: 'high' }),
        plan({ id: 'c', specVersion: 2, runId: 'r3', runNumber: 3, confidence: 'high' }),
      ],
      version: 2,
      expected: [['c', 2, true]],
    },
    {
      name: 'AIDP-55: the newest earlier version with a plan is used, not the oldest',
      plans: [
        plan({ id: 'a', confidence: 'high' }),
        plan({ id: 'b', specVersion: 2, runId: 'r2', runNumber: 2, confidence: 'high' }),
      ],
      version: 3,
      expected: [['b', 2, true]],
    },
    {
      name: 'AIDP-55: a later version is never shown to an earlier run',
      plans: [plan({ id: 'a', specVersion: 3, confidence: 'high' })],
      version: 2,
      expected: [],
    },
  ]
  it.each(ACROSS)('$name', ({ plans, version, expected }) => {
    const found = previousPlans(plans, [], version)
    expect(found.map((p) => [p.plan.id, p.specVersion, p.accepted])).toEqual(expected)
    expect(found.every((p) => p.referenced === false)).toBe(true)
  })

  it.each(PREV)('$name', ({ plans, approvals, exclude, expected }) => {
    const found = previousPlans(plans, approvals, 1, exclude)
    expect(found.map((p) => [p.plan.id, p.accepted])).toEqual(expected)
    expect(found.every((p) => p.referenced === false)).toBe(true)
  })

  it('AC3: answers on revisions 1 and 2 bring them back after the newest, once each', () => {
    const t = (n: number) => new Date(2026, 2, 1, 0, 0, n)
    const plans = [
      plan({ id: 'p1', runId: 'r2', runNumber: 2, bodyMd: 'p1', createdAt: t(1) }),
      plan({ id: 'p2', runId: 'r2', runNumber: 2, bodyMd: 'p2', createdAt: t(2) }),
      plan({ id: 'p3', runId: 'r2', runNumber: 2, bodyMd: 'p3', createdAt: t(3) }),
      plan({ id: 'x1', runId: 'r3', runNumber: 3, bodyMd: 'x1', createdAt: t(4) }),
    ]
    const approvals: PlanApprovalRecord[] = [
      answer('i1', 2, {
        runId: 'r2',
        contextMd: 'p1',
        answerText: 'Remove step 5',
        answeredAt: t(10),
      }),
      answer('i2', 2, { runId: 'r2', contextMd: 'p2', answerText: 'Split it', answeredAt: t(11) }),
      answer('i3', 2, {
        runId: 'r2',
        contextMd: 'p3',
        optionId: 'approve',
        answerText: null,
        answeredAt: t(12),
      }),
      answer('i4', 3, { runId: 'r3', contextMd: 'x1', answerText: 'own', answeredAt: t(13) }),
    ]
    const found = previousPlans(plans, approvals, 1, 'r3')
    expect(found.map((p) => [p.plan.id, p.revision, p.referenced])).toEqual([
      ['p3', 3, false],
      ['p1', 1, true],
      ['p2', 2, true],
    ])
  })
})

interface RevisionCase {
  name: string
  plans: { id: string; runId: string; at: number }[]
  expected: Record<string, number>
}
const REVISIONS: RevisionCase[] = [
  {
    name: 'AC1: numbering restarts for each run',
    plans: [
      { id: 'a1', runId: 'A', at: 1 },
      { id: 'a2', runId: 'A', at: 2 },
      { id: 'a3', runId: 'A', at: 3 },
      { id: 'b1', runId: 'B', at: 4 },
      { id: 'b2', runId: 'B', at: 5 },
    ],
    expected: { a1: 1, a2: 2, a3: 3, b1: 1, b2: 2 },
  },
  {
    name: 'AC1: input order sets the order of equal times',
    plans: [
      { id: 'x', runId: 'A', at: 1 },
      { id: 'y', runId: 'A', at: 1 },
    ],
    expected: { x: 1, y: 2 },
  },
  {
    name: 'AC1: a run is numbered by time, not by input position',
    plans: [
      { id: 'late', runId: 'A', at: 9 },
      { id: 'early', runId: 'A', at: 2 },
    ],
    expected: { early: 1, late: 2 },
  },
]
describe('planRevisions', () => {
  it.each(REVISIONS)('$name', ({ plans, expected }) => {
    const records = plans.map((p) =>
      plan({ id: p.id, runId: p.runId, createdAt: new Date(2026, 3, 1, 0, 0, p.at) }),
    )
    expect(Object.fromEntries(planRevisions(records))).toEqual(expected)
  })
})

const at = (n: number) => new Date(2026, 1, 1, 0, 0, n)
const answer = (
  id: string,
  runNumber: number,
  over: Partial<PlanApprovalRecord> = {},
): PlanApprovalRecord => ({
  id,
  runId: `run${runNumber}`,
  runNumber,
  specVersion: 1,
  contextMd: 'plan',
  optionId: null,
  answerText: 'words',
  answeredAt: at(Number(id.slice(1))),
  ...over,
})

interface AnswerCase {
  name: string
  approvals: PlanApprovalRecord[]
  version: number
  expected: { run: number; specVersion: number; approved: boolean; text: string }[]
}
const ANSWERS: AnswerCase[] = [
  {
    name: 'AC1: spec version, approve flag, blank answers; every run and version, the current one included',
    approvals: [
      answer('i1', 2, { answerText: 'two' }),
      answer('i2', 3, { optionId: 'approve', answerText: 'three' }),
      answer('i3', 3, { optionId: 'approve', answerText: null }),
      answer('i4', 4, { answerText: 'four' }),
      answer('i5', 5, { specVersion: 2, answerText: 'five' }),
    ],
    version: 1,
    expected: [
      { run: 2, specVersion: 1, approved: false, text: 'two' },
      { run: 3, specVersion: 1, approved: true, text: 'three' },
      { run: 4, specVersion: 1, approved: false, text: 'four' },
      { run: 5, specVersion: 2, approved: false, text: 'five' },
    ],
  },
  {
    name: 'AC2: oldest answered first, whatever the insertion order',
    approvals: [
      answer('i1', 2, { answerText: 'late', answeredAt: at(20) }),
      answer('i2', 3, { answerText: 'early', answeredAt: at(10) }),
    ],
    version: 1,
    expected: [
      { run: 3, specVersion: 1, approved: false, text: 'early' },
      { run: 2, specVersion: 1, approved: false, text: 'late' },
    ],
  },
  {
    name: 'AC3: the same answered time is ordered by approval id',
    approvals: [
      answer('i2', 3, { answerText: 'greater', answeredAt: at(5) }),
      answer('i1', 2, { answerText: 'lesser', answeredAt: at(5) }),
    ],
    version: 1,
    expected: [
      { run: 2, specVersion: 1, approved: false, text: 'lesser' },
      { run: 3, specVersion: 1, approved: false, text: 'greater' },
    ],
  },
  {
    name: 'AC4: whitespace-only text is dropped',
    approvals: [answer('i1', 2, { answerText: ' \n\t ' })],
    version: 1,
    expected: [],
  },
  {
    name: 'AC4: text is trimmed',
    approvals: [answer('i1', 2, { answerText: '\n\n keep it \n\n' })],
    version: 1,
    expected: [{ run: 2, specVersion: 1, approved: false, text: 'keep it' }],
  },
]

describe('planAnswers', () => {
  it.each(ANSWERS)('$name', ({ approvals, expected }) => {
    expect(planAnswers(approvals)).toEqual(expected.map((e) => ({ ...e, revision: null })))
  })

  it('AC2: revision by text within the run; null for another run, no match, or no plans', () => {
    const t = (n: number) => new Date(2026, 4, 1, 0, 0, n)
    const plans = [
      plan({ id: 'p1', runId: 'run2', runNumber: 2, bodyMd: 'p1', createdAt: t(1) }),
      plan({ id: 'p2', runId: 'run2', runNumber: 2, bodyMd: 'p2', createdAt: t(2) }),
      plan({ id: 'p3', runId: 'run2', runNumber: 2, bodyMd: 'p3', createdAt: t(3) }),
      plan({ id: 'o', runId: 'run9', runNumber: 9, bodyMd: 'other', createdAt: t(4) }),
      plan({ id: 'd1', runId: 'run4', runNumber: 4, bodyMd: 'same', createdAt: t(10) }),
      plan({ id: 'd2', runId: 'run4', runNumber: 4, bodyMd: 'same', createdAt: t(30) }),
    ]
    const approvals = [
      answer('i1', 2, { contextMd: 'p1', answeredAt: t(11) }),
      answer('i2', 2, { contextMd: 'p2', answeredAt: t(12) }),
      answer('i3', 2, { contextMd: 'p3', answeredAt: t(13) }),
      answer('i4', 2, { contextMd: 'other', answeredAt: t(14) }),
      answer('i5', 2, { contextMd: 'nothing', answeredAt: t(15) }),
      answer('i6', 4, { contextMd: 'same', answeredAt: t(20) }),
      answer('i7', 4, { contextMd: 'same', answeredAt: t(40) }),
      answer('i8', 4, { contextMd: null, answeredAt: t(41) }),
    ]
    expect(planAnswers(approvals, plans).map((a) => a.revision)).toEqual([
      1,
      2,
      3,
      null,
      null,
      1,
      2,
      null,
    ])
    expect(planAnswers(approvals).map((a) => a.revision)).toEqual(approvals.map(() => null))
  })

  it('AC2: equal texts all saved after the answer give the newest of them', () => {
    const t = (n: number) => new Date(2026, 4, 1, 0, 0, n)
    const plans = [
      plan({ id: 'a', runId: 'run2', runNumber: 2, bodyMd: 's', createdAt: t(5) }),
      plan({ id: 'b', runId: 'run2', runNumber: 2, bodyMd: 's', createdAt: t(6) }),
    ]
    const found = planAnswers([answer('i1', 2, { contextMd: 's', answeredAt: t(1) })], plans)
    expect(found[0]?.revision).toBe(2)
  })

  it('AIDP-55: answers on v1 and v2, oldest first; answersOn keeps only the asked version', () => {
    const approvals = [
      answer('i2', 3, { specVersion: 2, answerText: 'on two' }),
      answer('i1', 2, { specVersion: 1, answerText: 'on one', optionId: 'approve' }),
    ]
    const all = planAnswers(approvals)
    expect(all).toEqual([
      { run: 2, specVersion: 1, approved: true, text: 'on one', revision: null },
      { run: 3, specVersion: 2, approved: false, text: 'on two', revision: null },
    ])
    expect(answersOn(all, 2)).toEqual([
      { run: 3, specVersion: 2, approved: false, text: 'on two', revision: null },
    ])
  })
})

interface AcceptedCase {
  name: string
  plans: PlanRecord[]
  approvals: PlanApprovalRecord[]
  expected: string | undefined
}
const ACCEPTED: AcceptedCase[] = [
  {
    name: 'the newest accepted plan of the run wins',
    plans: [
      plan({ id: 'p1', confidence: 'high' }),
      plan({ id: 'p2', confidence: 'medium' }),
      plan({ id: 'p3', confidence: 'high', runId: 'r2' }),
    ],
    approvals: [],
    expected: 'p1',
  },
  {
    name: 'an unapproved medium plan is not accepted',
    plans: [plan({ id: 'p1', confidence: 'medium' })],
    approvals: [],
    expected: undefined,
  },
  {
    name: 'an approved medium plan is accepted',
    plans: [plan({ id: 'p1', confidence: 'medium' })],
    approvals: [approve('r1', 'body p1')],
    expected: 'p1',
  },
]

describe('acceptedPlanOf', () => {
  it.each(ACCEPTED)('$name', ({ plans, approvals, expected }) => {
    expect(acceptedPlanOf(plans, approvals, 'r1')?.id).toBe(expected)
  })
})

interface NoteCase {
  name: string
  plans: PlanRecord[]
  approvals: PlanApprovalRecord[]
  runId: string
  expected: string | null
}
const noted = (
  runId: string,
  contextMd: string,
  answerText: string | null,
  optionId: string | null = 'approve',
  seconds = 1,
): PlanApprovalRecord => ({
  ...approve(runId, contextMd, optionId),
  answerText,
  answeredAt: new Date(2026, 0, 1, 0, 0, seconds),
})
const NOTES: NoteCase[] = [
  {
    name: 'an approval with words whose context equals the plan gives the trimmed words',
    plans: [plan({ id: 'a' })],
    approvals: [noted('r1', 'body a', '  Keep tests in tests/unit.\n')],
    runId: 'r1',
    expected: 'Keep tests in tests/unit.',
  },
  {
    name: 'an approval with blank words gives null',
    plans: [plan({ id: 'a' })],
    approvals: [noted('r1', 'body a', '  \n')],
    runId: 'r1',
    expected: null,
  },
  {
    name: 'a high-confidence plan with no approval gives null',
    plans: [plan({ id: 'a', confidence: 'high' })],
    approvals: [],
    runId: 'r1',
    expected: null,
  },
  {
    name: 'an approval whose context differs from the plan gives null',
    plans: [plan({ id: 'a' })],
    approvals: [noted('r1', 'another body', 'Note.')],
    runId: 'r1',
    expected: null,
  },
  {
    name: 'a copy of run 1’s plan gives the note approved there',
    plans: [
      plan({ id: 'a' }),
      plan({ id: 'b', runId: 'r2', runNumber: 2, bodyMd: 'body a', copiedFromRun: 1 }),
    ],
    approvals: [noted('r1', 'body a', 'Keep tests in tests/unit.')],
    runId: 'r2',
    expected: 'Keep tests in tests/unit.',
  },
  {
    name: 'a copy of a copy gives run 1’s note',
    plans: [
      plan({ id: 'a' }),
      plan({ id: 'b', runId: 'r2', runNumber: 2, bodyMd: 'body a', copiedFromRun: 1 }),
      plan({ id: 'c', runId: 'r3', runNumber: 3, bodyMd: 'body a', copiedFromRun: 2 }),
    ],
    approvals: [noted('r1', 'body a', 'Keep tests in tests/unit.')],
    runId: 'r3',
    expected: 'Keep tests in tests/unit.',
  },
  {
    name: 'an earlier words-only answer and a later approval give the note only',
    plans: [plan({ id: 'a' })],
    approvals: [
      noted('r1', 'body a', 'Split step 2.', null, 1),
      noted('r1', 'body a', 'Keep tests in tests/unit.', 'approve', 2),
    ],
    runId: 'r1',
    expected: 'Keep tests in tests/unit.',
  },
]

describe('planNote', () => {
  it.each(NOTES)('$name', ({ plans, approvals, runId, expected }) => {
    expect(planNote(plans, approvals, runId)).toBe(expected)
  })
})
