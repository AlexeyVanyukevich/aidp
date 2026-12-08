import { describe, expect, it } from 'vitest'
import {
  useScenarioBoard,
  ASK,
  NOT_SAVED_REASON,
  PLAN,
  SUGGESTION,
  approvedTask,
  askHelp,
  builds,
  daemon,
  eventsOf,
  fleet,
  helpsOf,
  pausedOnQuestion,
  runs,
  state,
  suggestOneAtATime,
  task,
  until,
} from './harness.js'

useScenarioBoard(import.meta.filename)

describe('a help beside a paused run', () => {
  it('saves its result, leaves the asking run and phase paused, and sends no checkpoint', async () => {
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[ASK], builds('export const delays = [1, 2, 4, 8]\n')],
      helper: [[SUGGESTION]],
    })
    const { taskId, approvalId } = await pausedOnQuestion(f)
    const checkpointsBefore = (await eventsOf('checkpoint')).length

    const queued = await askHelp(approvalId, { mode: 'suggest' })
    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await helpsOf(taskId))[0]?.status === 'succeeded', 'the help')
    // The process ends itself once it has saved; the Help phase closes with it.
    await until(
      async () => (await runs(taskId))[0]?.phases.at(-1)?.status === 'succeeded',
      'the Help phase to close',
    )
    stop.abort()
    await loop

    const [shown] = await helpsOf(taskId)
    expect(shown).toMatchObject({ id: queued.id, result: { mode: 'suggest', option_id: 'b' } })
    const [run] = await runs(taskId)
    expect(run!.status).toBe('paused')
    expect(run!.phases.map((p) => `${p.name}:${p.status}`)).toEqual([
      'plan:succeeded',
      'build:paused',
      'help:succeeded',
    ])
    expect(run!.current_phase).toBe('build')
    expect(await task(taskId)).toMatchObject({ state: 'needs_approval' })
    expect((await eventsOf('checkpoint')).length).toBe(checkpointsBefore)
    expect((await eventsOf('error')).filter((e) => e.payload.blocks === true)).toEqual([])
  })

  it('fails a help whose process ends without a result, and lets it be asked again', async () => {
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[ASK], builds('export const delays = [1, 2, 4, 8]\n')],
      helper: [[]],
    })
    const { taskId, approvalId } = await pausedOnQuestion(f)
    await askHelp(approvalId, { mode: 'explain' })
    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await helpsOf(taskId))[0]?.status === 'failed', 'the failure')
    stop.abort()
    await loop
    expect((await helpsOf(taskId))[0]).toMatchObject({
      status: 'failed',
      reason: NOT_SAVED_REASON,
    })
    expect((await runs(taskId))[0]!.status).toBe('paused')
    const again = await askHelp(approvalId, { mode: 'explain' })
    expect(again.status).toBe('queued')
  })

  it('carries three helps beside a running Build, and the fourth waits', async () => {
    const BATCH = {
      tool: 'request_approval',
      args: {
        kind: 'questions',
        questions: [
          { question: 'How many retries?', options: [{ id: 'a', label: 'Three' }] },
          { question: 'How long a delay?', options: [{ id: 'a', label: 'One second' }] },
        ],
      },
    }
    const f = fleet({
      byTitle: {
        Alpha: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[BATCH], builds('export const delays = [1]\n')],
          helper: [[{ sleep: 2500 }]],
        },
        Beta: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[{ sleep: 7000 }, ...builds('export const delays = [2]\n')]],
          helper: [[{ sleep: 2500 }]],
        },
      },
    })
    const { taskId, approvalId } = await pausedOnQuestion(f, 'Alpha')
    const other = await approvedTask('Beta')
    await suggestOneAtATime()
    const daemon = f.daemon()
    const build = daemon.runOnce()
    await until(
      async () => (await runs(other))[0]?.phases.some((p) => p.name === 'build') === true,
      'the busy Build',
    )

    for (const question_index of [0, 1])
      for (const mode of ['suggest', 'explain']) await askHelp(approvalId, { mode, question_index })
    const stop = new AbortController()
    const loop = daemon.helpLoop(stop.signal)
    await until(
      async () => (await helpsOf(taskId)).filter((h) => h.status === 'running').length === 3,
      'three running helps',
    )
    const during = await helpsOf(taskId)
    expect(during.filter((h) => h.status === 'queued')).toHaveLength(1)
    expect((await runs(other))[0]!.status).toBe('running')

    await until(
      async () => (await helpsOf(taskId)).every((h) => h.status === 'failed'),
      'every help to end',
      30_000,
    )
    stop.abort()
    await loop
    await build
  }, 60_000)
})
