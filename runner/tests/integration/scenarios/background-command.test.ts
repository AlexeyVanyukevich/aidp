import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  useScenarioBoard,
  PLAN,
  approvedTask,
  daemon,
  eventsOf,
  fleet,
  report,
  runs,
  state,
  target,
} from './harness.js'

useScenarioBoard(import.meta.filename)

// The backlog entry slice 3 took: a builder that backgrounded a command and ended its turn lost
// the work. The guard refuses the background, so the work stays in the turn (slice 3 spec, §10).
describe('a command sent to the background', () => {
  it('is refused; the builder runs it in the foreground, and the files gate sends it round to remove what is outside the plan', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [
        [
          { bash: 'echo late > background.txt', background: true },
          { bash: 'echo ran > foreground.txt' },
          { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
          { commit: 'back off' },
        ],
        [{ bash: 'git rm -q foreground.txt' }, { commit: 'remove foreground.txt' }],
      ],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(await state(taskId)).toBe('review')
    expect(f.calls().some((c) => c.denied === 'Bash')).toBe(true)
    const files = execFileSync(
      'git',
      ['-C', target.remote, 'ls-tree', '-r', '--name-only', 'board/PAY-1-r1'],
      { encoding: 'utf8' },
    )
    expect(files).not.toContain('foreground.txt')
    expect(files).not.toContain('background.txt')
    const gates = (await eventsOf('tool_call')).filter((e) => e.tool === 'files_gate')
    expect(gates.map((e) => e.status)).toEqual(['error', 'ok'])
    const paths = (gates[0]!.payload as { violations: { path: string }[] }).violations.map(
      (v) => v.path,
    )
    expect(paths).toContain('foreground.txt')
    expect(paths).not.toContain('background.txt')
  })
})
