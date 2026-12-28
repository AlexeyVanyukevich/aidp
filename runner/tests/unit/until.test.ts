import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DAEMON_WAIT_MS, until } from '../integration/scenarios/wait.js'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Row = {
  name: string
  /** The limit passed to `until`; undefined means the default. */
  limit: number | undefined
  /** Fake milliseconds after which the check turns true; null means never. */
  trueAfter: number | null
  expected: 'resolves' | 'rejects'
}

const ROWS: Row[] = [
  {
    name: 'a check true after 45 s resolves with DAEMON_WAIT_MS',
    limit: DAEMON_WAIT_MS,
    trueAfter: 45_000,
    expected: 'resolves',
  },
  {
    name: 'a check true after 25 s rejects on the default limit',
    limit: undefined,
    trueAfter: 25_000,
    expected: 'rejects',
  },
  {
    name: 'a check true after 10 s resolves on the default limit',
    limit: undefined,
    trueAfter: 10_000,
    expected: 'resolves',
  },
]

describe('until', () => {
  it('DAEMON_WAIT_MS is 90 000 ms', () => {
    expect(DAEMON_WAIT_MS).toBe(90_000)
  })

  it.each(ROWS)('$name', async ({ limit, trueAfter, expected }) => {
    const start = Date.now()
    const check = async () => trueAfter !== null && Date.now() - start >= trueAfter
    const settled = (
      limit === undefined ? until(check, 'the thing') : until(check, 'the thing', limit)
    ).then(
      () => 'resolves',
      (e: unknown) => (e instanceof Error ? e.message : 'other'),
    )
    await vi.advanceTimersByTimeAsync(100_000)
    const outcome = await settled
    if (expected === 'resolves') expect(outcome).toBe('resolves')
    else expect(outcome).toBe('timed out waiting for the thing')
  })

  it('is pending at its limit and rejects one poll later', async () => {
    let state = 'pending'
    const settled = until(async () => false, 'the thing', 1_000).catch((e: Error) => {
      state = e.message
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(state).toBe('pending')
    await vi.advanceTimersByTimeAsync(100)
    await settled
    expect(state).toBe('timed out waiting for the thing')
  })
})
