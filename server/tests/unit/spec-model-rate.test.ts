import { describe, expect, it } from 'vitest'
import { formatSpecModelRate, type ModelRate } from '../../src/modules/approvals/spec-model-rate.js'

const rate = (o: Partial<ModelRate> & { model: string }): ModelRate => ({
  runs: 1,
  tasks: 1,
  runsPerTask: 1,
  questions: 0,
  questionsPerRun: 0,
  costUsd: 0,
  costPerRunUsd: 0,
  unpriced: 0,
  ...o,
})

interface Case {
  name: string
  input: ModelRate[]
  lines: string[]
}

const CASES: Case[] = [
  {
    name: 'models given out of order print sorted by name',
    input: [rate({ model: 'sonnet' }), rate({ model: 'opus' })],
    lines: [
      'opus runs 1 tasks 1 runs_per_task 1.00 questions 0 questions_per_run 0.00 cost_usd 0.00 cost_per_run_usd 0.00 unpriced 0',
      'sonnet runs 1 tasks 1 runs_per_task 1.00 questions 0 questions_per_run 0.00 cost_usd 0.00 cost_per_run_usd 0.00 unpriced 0',
    ],
  },
  {
    name: 'ratios and dollars round to two decimals',
    input: [
      rate({
        model: 'opus',
        runs: 3,
        tasks: 2,
        runsPerTask: 1.5,
        questions: 7,
        questionsPerRun: 7 / 3,
        costUsd: 10.005,
        costPerRunUsd: 10 / 3,
      }),
    ],
    lines: [
      'opus runs 3 tasks 2 runs_per_task 1.50 questions 7 questions_per_run 2.33 cost_usd 10.01 cost_per_run_usd 3.33 unpriced 0',
    ],
  },
  {
    name: 'a model with unpriced phases',
    input: [
      rate({
        model: 'sonnet',
        runs: 2,
        tasks: 2,
        runsPerTask: 1,
        costUsd: 1,
        costPerRunUsd: 0.5,
        unpriced: 2,
      }),
    ],
    lines: [
      'sonnet runs 2 tasks 2 runs_per_task 1.00 questions 0 questions_per_run 0.00 cost_usd 1.00 cost_per_run_usd 0.50 unpriced 2',
    ],
  },
  { name: 'an empty result', input: [], lines: ['no spec runs'] },
]

describe('formatSpecModelRate', () => {
  it.each(CASES)('$name', ({ input, lines }) => {
    expect(formatSpecModelRate(input)).toEqual(lines)
  })
})
