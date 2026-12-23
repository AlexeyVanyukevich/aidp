export interface FailureLimiter {
  /** Seconds until the key may try again, or null while it is under the limit. */
  retryAfter(key: string): number | null
  /** Records one failed attempt by the key. */
  fail(key: string): void
}

/**
 * Counts failures per key within a sliding window, in memory. It takes the clock, so a test
 * moves time without sleeping.
 */
export function createFailureLimiter(options: {
  clock: () => Date
  max: number
  windowMs: number
}): FailureLimiter {
  const failures = new Map<string, number[]>()

  const recent = (key: string, now: number): number[] => {
    const kept = (failures.get(key) ?? []).filter((at) => at > now - options.windowMs)
    if (kept.length === 0) failures.delete(key)
    else failures.set(key, kept)
    return kept
  }

  return {
    retryAfter(key) {
      const now = options.clock().getTime()
      const kept = recent(key, now)
      if (kept.length < options.max) return null
      const oldest = kept[kept.length - options.max]!
      return Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000))
    },
    fail(key) {
      const now = options.clock().getTime()
      const kept = recent(key, now)
      kept.push(now)
      failures.set(key, kept)
      // Other keys' stale entries are dropped as the map grows, so it cannot grow without end.
      if (failures.size > 10_000) for (const other of [...failures.keys()]) recent(other, now)
    },
  }
}
