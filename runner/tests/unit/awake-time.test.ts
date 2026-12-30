import { describe, expect, it } from 'vitest'
import { AwakeTime } from '../../src/awake-time.js'

const STRETCHES = [
  { name: 'a second', stretchMs: 1_000, awakeMs: 1_000, sleptMs: 0 },
  { name: 'the longest stretch all spent awake', stretchMs: 10_000, awakeMs: 10_000, sleptMs: 0 },
  { name: 'a longer stretch', stretchMs: 10_001, awakeMs: 1_000, sleptMs: 9_001 },
  { name: 'a clock that went back', stretchMs: -5_000, awakeMs: 0, sleptMs: 0 },
]

describe('AwakeTime', () => {
  it.each(STRETCHES)('AC4: counts $name', ({ stretchMs, awakeMs, sleptMs }) => {
    const time = new AwakeTime(100_000)
    time.read(100_000 + stretchMs)
    expect({ awakeMs: time.awakeMs, sleptMs: time.sleptMs }).toEqual({ awakeMs, sleptMs })
  })
})
