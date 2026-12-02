import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  countRecommendationChoices,
  type RateCounts,
  type RateOptions,
} from '../../src/modules/approvals/recommendation-rate.js'
import type { ApprovalKind, HelpMode, HelpStatus } from '../../src/shared/vocabulary.js'
import { seedRunningRun } from './fixtures.js'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'

beforeEach(resetDb)
afterAll(closeTestDb)

type Answer = { question_id: string; option_id?: string; text?: string; reasoning: string }
type BatchSeed = { id: string; recommendation: string | null }
interface HelpSeed {
  mode: HelpMode
  status?: HelpStatus
  questionIndex?: number
  createdAt?: string
  optionId?: string
  answers?: Answer[]
}
interface Case {
  name: string
  kind: ApprovalKind
  recommendation: string | null
  questions?: BatchSeed[]
  help: HelpSeed
  options?: RateOptions
  expected: RateCounts
}

const none = { chose: 0, total: 0 }
const counts = (c: Partial<RateCounts>): RateCounts => ({
  lone: none,
  batch_question: none,
  whole_batch: none,
  ...c,
})
const answer = (question_id: string, option_id?: string): Answer => ({
  question_id,
  ...(option_id === undefined ? { text: 'in words' } : { option_id }),
  reasoning: 'because',
})
const batch: BatchSeed[] = [
  { id: 'q1', recommendation: 'a' },
  { id: 'q2', recommendation: 'b' },
  { id: 'q3', recommendation: null },
]

const CASES: Case[] = [
  {
    name: 'a lone question that picks the recommendation',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', optionId: 'a' },
    expected: counts({ lone: { chose: 1, total: 1 } }),
  },
  {
    name: 'a lone question that picks another option',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', optionId: 'b' },
    expected: counts({ lone: { chose: 0, total: 1 } }),
  },
  {
    name: 'a lone request without a recommendation',
    kind: 'question',
    recommendation: null,
    help: { mode: 'suggest', optionId: 'a' },
    expected: counts({}),
  },
  {
    name: 'a batch question uses the recommendation at its index',
    kind: 'questions',
    recommendation: null,
    questions: batch,
    help: { mode: 'suggest', questionIndex: 1, optionId: 'b' },
    expected: counts({ batch_question: { chose: 1, total: 1 } }),
  },
  {
    name: 'a batch question without a recommendation',
    kind: 'questions',
    recommendation: null,
    questions: batch,
    help: { mode: 'suggest', questionIndex: 2, optionId: 'a' },
    expected: counts({}),
  },
  {
    name: 'a whole-batch help counts each answer, matched by question id',
    kind: 'questions',
    recommendation: null,
    questions: batch,
    help: {
      mode: 'suggest_all',
      answers: [answer('q2', 'b'), answer('q1', 'z'), answer('q3', 'a'), answer('q1', 'a')],
    },
    expected: counts({ whole_batch: { chose: 2, total: 3 } }),
  },
  {
    name: 'a suggestion in words alone counts in the total, not as a choice',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest' },
    expected: counts({ lone: { chose: 0, total: 1 } }),
  },
  {
    name: 'a failed help',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', status: 'failed', optionId: 'a' },
    expected: counts({}),
  },
  {
    name: 'an explain help',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'explain', optionId: 'a' },
    expected: counts({}),
  },
  {
    name: 'a help before since',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', optionId: 'a', createdAt: '2026-11-01T00:00:00Z' },
    options: { since: '2026-11-02T00:00:00Z' },
    expected: counts({}),
  },
  {
    name: 'a help exactly at since',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', optionId: 'a', createdAt: '2026-11-02T00:00:00Z' },
    options: { since: '2026-11-02T00:00:00Z' },
    expected: counts({ lone: { chose: 1, total: 1 } }),
  },
  {
    name: 'a help exactly at before',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', optionId: 'a', createdAt: '2026-11-02T00:00:00Z' },
    options: { before: '2026-11-02T00:00:00Z' },
    expected: counts({}),
  },
  {
    name: 'since keeps its offset',
    kind: 'question',
    recommendation: 'a',
    help: { mode: 'suggest', optionId: 'a', createdAt: '2026-11-02T00:30:00Z' },
    options: { since: '2026-11-02T03:00:00+03:00' },
    expected: counts({ lone: { chose: 1, total: 1 } }),
  },
]

async function seed(c: {
  kind: ApprovalKind
  recommendation: string | null
  questions?: BatchSeed[]
}) {
  const run = await seedRunningRun(getTestDb())
  const approval = await getTestDb()
    .insertInto('approval_requests')
    .values({
      run_id: run.runId,
      kind: c.kind,
      question: 'Which?',
      options: '[]',
      recommendation: c.recommendation,
      status: 'open',
      questions:
        c.questions === undefined
          ? null
          : JSON.stringify(c.questions.map((q) => ({ ...q, question: 'q', options: [] }))),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { runId: run.runId, approvalId: approval.id }
}

async function addHelp(s: { runId: string; approvalId: string }, h: HelpSeed) {
  const result =
    h.mode === 'suggest_all'
      ? { mode: 'suggest_all', answers: (h.answers ?? []).map((a) => ({ ...a, unsure: false })) }
      : {
          mode: h.mode,
          ...(h.optionId === undefined ? { text: 'in words' } : { option_id: h.optionId }),
          reasoning: 'because',
          unsure: false,
        }
  return getTestDb()
    .insertInto('helps')
    .values({
      run_id: s.runId,
      approval_id: s.approvalId,
      decision: 'question',
      mode: h.mode,
      status: h.status ?? 'succeeded',
      question_index: h.questionIndex ?? null,
      result: JSON.stringify(result),
      created_at: new Date(h.createdAt ?? '2026-11-20T10:00:00Z'),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
}

describe('countRecommendationChoices counts', () => {
  it.each(CASES)('$name', async (c) => {
    await addHelp(await seed(c), c.help)
    const got = await countRecommendationChoices(getTestDb(), c.options ?? {})
    expect(got.counts).toEqual(c.expected)
  })

  it('leaves out a decision help', async () => {
    const s = await seed({ kind: 'question', recommendation: 'a' })
    await getTestDb()
      .insertInto('helps')
      .values({
        run_id: s.runId,
        approval_id: null,
        decision: 'spec_review',
        mode: 'review',
        status: 'succeeded',
        result: JSON.stringify({ mode: 'review', option_id: 'a', reasoning: 'x', unsure: false }),
      })
      .execute()
    const got = await countRecommendationChoices(getTestDb(), {})
    expect(got.counts).toEqual(counts({}))
  })
})

describe('countRecommendationChoices sample', () => {
  const seedDisagreeing = async (n: number) => {
    const s = await seed({ kind: 'question', recommendation: 'a' })
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      const h = await addHelp(s, {
        mode: 'suggest',
        optionId: 'b',
        createdAt: `2026-11-20T10:${String(i).padStart(2, '0')}:00Z`,
      })
      ids.push(h.id)
    }
    await addHelp(s, { mode: 'suggest', optionId: 'a', createdAt: '2026-11-21T00:00:00Z' })
    return ids
  }

  it('keeps the 10 latest of 12 disagreeing, newest first', async () => {
    const ids = await seedDisagreeing(12)
    const got = await countRecommendationChoices(getTestDb(), {})
    expect(got.counts.lone).toEqual({ chose: 1, total: 13 })
    expect(got.sample.map((e) => e.helpId)).toEqual(ids.slice(2).reverse())
    expect(got.sample[0]).toMatchObject({
      kind: 'lone',
      questionId: null,
      picked: 'b',
      recommendation: 'a',
      reasoning: 'because',
    })
  })

  it('keeps all 3 of 3 disagreeing', async () => {
    const ids = await seedDisagreeing(3)
    const got = await countRecommendationChoices(getTestDb(), {})
    expect(got.sample.map((e) => e.helpId)).toEqual(ids.reverse())
  })

  it('names the batch question and none for words alone', async () => {
    const s = await seed({ kind: 'questions', recommendation: null, questions: batch })
    await addHelp(s, { mode: 'suggest_all', answers: [answer('q2')] })
    const got = await countRecommendationChoices(getTestDb(), {})
    expect(got.sample).toMatchObject([
      { kind: 'whole_batch', questionId: 'q2', picked: null, recommendation: 'b' },
    ])
  })
})
