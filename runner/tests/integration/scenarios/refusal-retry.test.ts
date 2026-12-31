import { describe, expect, it } from 'vitest'
import { useScenarioBoard, approvedTask, daemon, db, fleet, task } from './harness.js'

useScenarioBoard(import.meta.filename)

/** A planner that ends every time with no result line; the fake repeats a list's last call. */
const SCRIPT = { planner: [[{ exit: 1 }]] }

describe('a phase process that ends without a result', () => {
  it.each([
    ['daemon()', () => daemon(SCRIPT)],
    ['fleet()', () => fleet(SCRIPT).daemon()],
  ])('is retried after the harness’s short waits, then blocks: %s', async (_name, start) => {
    const taskId = await approvedTask()

    expect(await start().runOnce()).toBe('released')

    const retries = await db
      .selectFrom('events')
      .select('target')
      .where('tool', '=', 'refusal_retry')
      .orderBy('ts')
      .execute()
    expect(retries.map((e) => e.target)).toEqual([
      'retry 1 of 3 after 200 ms: no_result',
      'retry 2 of 3 after 200 ms: no_result',
      'retry 3 of 3 after 200 ms: no_result',
    ])
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'refused', refusal: 'no_result' },
    })
  })
})
