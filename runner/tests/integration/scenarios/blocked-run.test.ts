import { execFileSync } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Sweeper } from '../../../../server/src/modules/runs/sweeper.js'
import {
  useScenarioBoard,
  PLAN,
  api,
  approvedTask,
  builds,
  clock,
  daemon,
  db,
  fleet,
  report,
  runs,
  state,
  target,
  task,
  until,
  DAEMON_WAIT_MS,
} from './harness.js'

useScenarioBoard(import.meta.filename)

describe('a run that is blocked', () => {
  it('blocks on a push the remote refuses, and pushes on Resume', async () => {
    const taskId = await approvedTask()
    const hook = join(target.remote, 'hooks', 'pre-receive')
    writeFileSync(
      hook,
      '#!/bin/sh\n[ -f pushed-once ] && exit 0\ntouch pushed-once\necho "refused once" >&2\nexit 1\n',
    )
    chmodSync(hook, 0o755)
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('released')
    const blocked = await task(taskId)
    expect(blocked).toMatchObject({
      state: 'blocked',
      block: {
        cause: 'step_failed',
        stage: 'push',
        command: expect.stringContaining('push -u origin board/PAY-1-r1'),
      },
    })

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')
    expect(
      execFileSync('git', ['-C', target.remote, 'show', 'board/PAY-1-r1:src/retry.ts'], {
        encoding: 'utf8',
      }),
    ).toContain('[1, 2, 4]')
  })

  it('blocks a run whose runner died, and finishes it on Resume with a new runner', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[{ sleep: 60_000 }], builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    const child = f.child()
    await until(
      async () => (await runs(taskId))[0]?.current_phase === 'build',
      'Build to start',
      DAEMON_WAIT_MS,
    )
    await until(
      async () => f.calls().some((c) => c.agent === 'builder'),
      'the builder process to start',
      DAEMON_WAIT_MS,
    )
    await child.crash()
    await child.exited()

    // The sweeper, on a clock 100 s ahead: the runner's last heartbeat is past the limit.
    let now = Date.now() + 100_000
    const sweeper = new Sweeper(db, () => new Date(now), 600_000, { warn: () => undefined })
    await sweeper.tick()
    now += 1_000
    await sweeper.tick()
    expect(await task(taskId)).toMatchObject({ state: 'blocked', block: { cause: 'runner_lost' } })

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')
    const builders = f.calls().filter((c) => c.agent === 'builder')
    expect(builders.map((c) => c.resumed)).toEqual([false, true])
    await f.stopAll()
  }, 150_000)

  it('blocks a run when its daemon is stopped, and finishes it on Resume', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[{ sleep: 60_000 }], [report('pass')]],
    })
    const child = f.child()
    await until(
      async () => (await runs(taskId))[0]?.current_phase === 'verify',
      'Verify to start',
      DAEMON_WAIT_MS,
    )
    await until(
      async () => f.calls().some((c) => c.agent === 'verifier'),
      'the verifier process to start',
      DAEMON_WAIT_MS,
    )
    child.stop()
    await child.exited()
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'runner_stopped', stage: 'verify' },
    })

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')
    await f.stopAll()
  }, 150_000)
})
