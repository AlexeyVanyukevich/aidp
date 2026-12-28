import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { useScenarioBoard, approvedTask, db, fleet, until, DAEMON_WAIT_MS } from './harness.js'

useScenarioBoard(import.meta.filename)

describe('a runner with no RUNNER_ID', () => {
  it('claims under the id it stores in its home (AC11)', async () => {
    await approvedTask()
    const f = fleet({ planner: [[{ sleep: 60_000 }]] }, { RUNNER_ID: '' })
    const claimed = async () =>
      (await db.selectFrom('runs').select('runner_id').executeTakeFirst())?.runner_id ?? null
    const child = f.child()
    try {
      await until(async () => (await claimed()) !== null, 'the run to be claimed', DAEMON_WAIT_MS)
      const file = join(f.home, 'runner-id')
      expect(existsSync(file)).toBe(true)
      const id = readFileSync(file, 'utf8')
      expect(await claimed()).toBe(id)
      expect(id).toMatch(/-[0-9a-f]{8}$/)
    } finally {
      await child.crash()
      await child.exited()
    }
  })
})
