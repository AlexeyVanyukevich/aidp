import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BoardApi } from '../../../src/api.js'
import {
  useScenarioBoard,
  PLAN,
  RUNNER_KEY,
  SAVE,
  WRITES_MARKER,
  api,
  approvedTask,
  base,
  builds,
  daemon,
  db,
  draftingTask,
  eventsOf,
  fleet,
  rawLog,
  report,
  runs,
  setSetup,
  state,
  task,
} from './harness.js'
import { shellPath } from '../../fake/programs.js'

useScenarioBoard(import.meta.filename)

describe('the setup command', () => {
  it('reaches the runner in the claim', async () => {
    await setSetup(WRITES_MARKER)
    await approvedTask()
    const work = await new BoardApi(base, RUNNER_KEY).claim('probe', 1)
    expect(work).toMatchObject({ run: { project: { setup_command: WRITES_MARKER } } })
  })

  it('runs before the first phase of a delivery run, and sends its event', async () => {
    await setSetup(WRITES_MARKER)
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(rawLog(f).split('\n')[0]).toBe('setup setup.marker')
    const sent = (await eventsOf('tool_call')).filter((e) => e.tool === 'setup_command')
    expect(sent).toEqual([expect.objectContaining({ status: 'ok' })])
    expect(await state(taskId)).toBe('review')
  })

  it('runs before the spec-writer of a spec run', async () => {
    await setSetup(WRITES_MARKER)
    await draftingTask()
    const f = fleet({ 'spec-writer': [[SAVE]] })
    expect(await f.daemon().runOnce()).toBe('drafted')
    expect(rawLog(f).split('\n')[0]).toBe('setup setup.marker')
    const sent = (await eventsOf('tool_call')).filter((e) => e.tool === 'setup_command')
    expect(sent).toEqual([expect.objectContaining({ status: 'ok' })])
  })

  it('does not run, and sends nothing, when the project has none', async () => {
    await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('review')
    expect((await eventsOf('tool_call')).some((e) => e.tool === 'setup_command')).toBe(false)
  })

  it('blocks the run in prepare when it fails, and runs again on Resume', async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'flag-')), 'fixed')
    await setSetup(`[ -f '${shellPath(flag)}' ] && exit 0; echo boom-line; exit 1`)
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('released')
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed', stage: 'prepare', command: expect.stringContaining('boom') },
    })
    const errors = await eventsOf('error')
    expect(errors.at(-1)!.payload).toMatchObject({
      cause: 'step_failed',
      output: expect.stringContaining('boom-line'),
    })
    expect(f.calls()).toHaveLength(0)
    const checkpoints = await eventsOf('checkpoint')
    expect(checkpoints.at(-1)!.payload).toMatchObject({ stage: 'prepare' })

    writeFileSync(flag, '')
    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')
    expect(f.calls().length).toBeGreaterThan(0)
  })

  it('AC12: the blocked task says the setup command timed out, and at what limit', async () => {
    await setSetup('sleep 5')
    await db.updateTable('projects').set({ test_timeout_seconds: 1 }).execute()
    const taskId = await approvedTask()
    const f = fleet({ planner: [[{ tool: 'save_plan', args: PLAN }]] })
    expect(await f.daemon().runOnce()).toBe('released')
    expect(await task(taskId)).toMatchObject({
      block: {
        cause: 'step_failed',
        exit_code: null,
        timed_out: true,
        timeout_seconds: 1,
        slept_ms: 0,
      },
    })
  }, 60_000)

  // The project's own timeout bounds both commands; no environment variable is set here.
  const TIMEOUTS: {
    name: string
    setup: string
    test: string
    seconds: number
    tool: 'setup_command' | 'test_command'
    ended: boolean
  }[] = [
    {
      name: 'setup, 1 s project',
      setup: 'sleep 5',
      test: 'true',
      seconds: 1,
      tool: 'setup_command',
      ended: true,
    },
    {
      name: 'setup, default project',
      setup: 'sleep 5',
      test: 'true',
      seconds: 60,
      tool: 'setup_command',
      ended: false,
    },
    {
      name: 'test, 1 s project',
      setup: 'true',
      test: 'sleep 5; true',
      seconds: 1,
      tool: 'test_command',
      ended: true,
    },
    {
      name: 'test, default project',
      setup: 'true',
      test: 'sleep 5; true',
      seconds: 60,
      tool: 'test_command',
      ended: false,
    },
  ]
  it.each(TIMEOUTS)(
    'AC10: bounds the command by the project’s timeout ($name)',
    async ({ setup, test, seconds, tool, ended }) => {
      await setSetup(setup)
      await db.updateTable('projects').set({ test_timeout_seconds: seconds }).execute()
      await db.updateTable('project_test_commands').set({ command: test }).execute()
      await approvedTask()
      const f = fleet({
        planner: [[{ tool: 'save_plan', args: PLAN }]],
        builder: [builds('export const delays = [1, 2, 4]\n')],
        verifier: [[report('pass')]],
      })
      await f.daemon().runOnce()
      const sent = (await eventsOf('tool_call')).filter((e) => e.tool === tool)
      expect(sent.some((e) => (e.payload as { timed_out?: boolean }).timed_out === true)).toBe(
        ended,
      )
    },
    60_000,
  )
})
