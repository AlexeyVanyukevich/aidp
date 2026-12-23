import { describe, expect, it } from 'vitest'
import type { Daemon } from '../../../src/daemon.js'
import { askCheck, backlogTask, db, fleet, helpsOf, until, useScenarioBoard } from './harness.js'

useScenarioBoard(import.meta.filename)

const PREFIX = 'the helper ended with an error'
const LIMIT = "You've hit your session limit · resets 9:20pm (Europe/Minsk)"

/** Carries the queued helps with `daemon` until `finished`, then lets the help loop end. */
async function carry(daemon: Daemon, finished: () => Promise<boolean>) {
  const stop = new AbortController()
  const loop = daemon.helpLoop(stop.signal)
  await until(finished, 'the help to end', 30_000)
  stop.abort()
  await loop
}

const CASES: { name: string; title: string; text: string; reason: string }[] = [
  {
    name: 'a usage limit',
    title: 'Limited',
    text: LIMIT,
    reason: `${PREFIX}: ${LIMIT}`,
  },
  {
    name: 'a text of 600 characters',
    title: 'Long',
    text: 'x'.repeat(600),
    reason: `${PREFIX}: ${'x'.repeat(500 - PREFIX.length - 2)}`,
  },
  { name: 'an error with no text', title: 'Silent', text: '', reason: PREFIX },
]

describe('a help whose session ends with an error result', () => {
  it.each(CASES)(
    'AC10: fails with the session’s text after the cause: $name',
    async (row) => {
      const f = fleet({
        byTitle: { [row.title]: { helper: [[{ errorResult: row.text }]] } },
      })
      const taskId = await backlogTask(row.title)
      await askCheck(taskId)
      await carry(f.daemon(), async () => (await helpsOf(taskId))[0]?.status === 'failed')
      const stored = await db.selectFrom('helps').select(['status', 'reason']).execute()
      expect(stored).toEqual([{ status: 'failed', reason: row.reason }])
      expect(stored[0]?.reason?.length).toBeLessThanOrEqual(500)
    },
    60_000,
  )
})
