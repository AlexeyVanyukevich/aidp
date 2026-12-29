import { afterEach, describe, expect, it } from 'vitest'
import {
  PLAN,
  api,
  approvedTask,
  builds,
  db,
  fleet,
  report,
  task,
  useScenarioBoard,
} from './harness.js'

useScenarioBoard(import.meta.filename)

afterEach(() => {
  delete process.env.FAKE_CLAUDE_INIT_VERSION
})

describe('a Claude Code newer than the tested series (AC12)', () => {
  it('blocks the run until the board allows it, and one daemon carries it on without a restart', async () => {
    process.env.FAKE_CLAUDE_INIT_VERSION = '2.2.0'
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    const daemon = f.daemon()
    expect(await daemon.runOnce()).toBe('released')
    const blocked = await task(taskId)
    expect(blocked).toMatchObject({ state: 'blocked' })
    expect(JSON.stringify(blocked.block)).toContain('2.2.0')
    expect(JSON.stringify(blocked.block)).toContain('Settings')
    expect(JSON.stringify(blocked.block)).not.toContain('CLAUDE_ALLOW_UNTESTED')

    await db.updateTable('board_settings').set({ claude_allow_untested: true }).execute()
    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await daemon.runOnce()).toBe('review')
  })
})
