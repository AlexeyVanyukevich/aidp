import { describe, expect, it } from 'vitest'
import { workerCount } from '../workers.js'

describe('workerCount', () => {
  it.each([
    { cores: 1, expected: 1 },
    { cores: 2, expected: 1 },
    { cores: 5, expected: 2 },
    { cores: 16, expected: 8 },
    { cores: 32, expected: 8 },
  ])('gives $expected for $cores cores', ({ cores, expected }) => {
    expect(workerCount(cores)).toBe(expected)
  })
})
