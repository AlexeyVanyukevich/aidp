import { describe, expect, it } from 'vitest'
import { createFailureLimiter } from '../../src/shared/rate-limit.js'

const MIN = 60_000

function setup() {
  let now = Date.UTC(2026, 0, 1)
  const limiter = createFailureLimiter({ clock: () => new Date(now), max: 10, windowMs: 15 * MIN })
  return {
    limiter,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('failure limiter', () => {
  it('lets an address through until it has failed ten times', () => {
    const { limiter } = setup()
    for (let i = 0; i < 10; i++) {
      expect(limiter.retryAfter('a')).toBeNull()
      limiter.fail('a')
    }
    expect(limiter.retryAfter('a')).toBe(15 * 60)
  })

  it('does not affect another address', () => {
    const { limiter } = setup()
    for (let i = 0; i < 10; i++) limiter.fail('a')
    expect(limiter.retryAfter('b')).toBeNull()
  })

  it('frees the address once the window has passed', () => {
    const { limiter, advance } = setup()
    for (let i = 0; i < 10; i++) limiter.fail('a')
    advance(15 * MIN - 1)
    expect(limiter.retryAfter('a')).toBe(1)
    advance(1)
    expect(limiter.retryAfter('a')).toBeNull()
  })

  it('counts a failure only for the window it falls in', () => {
    const { limiter, advance } = setup()
    for (let i = 0; i < 9; i++) limiter.fail('a')
    advance(15 * MIN)
    limiter.fail('a')
    expect(limiter.retryAfter('a')).toBeNull()
  })
})
