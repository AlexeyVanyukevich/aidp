import { describe, expect, it } from 'vitest'
import {
  formatRecommendationRate,
  type RateResult,
} from '../../src/modules/approvals/recommendation-rate.js'

const result: RateResult = {
  counts: {
    lone: { chose: 3, total: 3 },
    batch_question: { chose: 4, total: 5 },
    whole_batch: { chose: 0, total: 0 },
  },
  sample: [
    {
      helpId: 'h1',
      createdAt: new Date('2026-11-20T10:00:00Z'),
      kind: 'batch_question',
      questionId: 'q2',
      picked: null,
      recommendation: 'b',
      reasoning: 'a long\nreasoning',
    },
  ],
}

describe('formatRecommendationRate', () => {
  const lines = formatRecommendationRate(result)

  it('prints one line per kind with suggestions, ordered by kind, then the total', () => {
    expect(lines.slice(0, 3)).toEqual(['batch_question 4/5', 'lone 3/3', 'total 7/8'])
  })

  it('prints the sample entry with every field and the reasoning in full', () => {
    const text = lines.slice(3).join('\n')
    for (const part of [
      'h1',
      '2026-11-20T10:00:00.000Z',
      'batch_question',
      'q2',
      'none',
      'b',
      'a long\nreasoning',
    ])
      expect(text).toContain(part)
  })
})
