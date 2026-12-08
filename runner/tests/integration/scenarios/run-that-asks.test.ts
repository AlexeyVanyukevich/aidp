import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  useScenarioBoard,
  ASK,
  PLAN,
  answer,
  api,
  approvedTask,
  builds,
  daemon,
  db,
  fleet,
  report,
  runs,
  state,
  target,
  task,
} from './harness.js'

useScenarioBoard(import.meta.filename)

describe('a run that asks', () => {
  it('pauses on the builder’s question, and resumes its session with the answer', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[ASK], builds('export const delays = [1, 2, 4, 8]\n')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('released')
    const waiting = await task(taskId)
    expect(waiting).toMatchObject({ state: 'needs_approval', approval: { kind: 'question' } })

    await answer(waiting.approval!.id, { option_id: 'b' })
    expect(await f.daemon().runOnce()).toBe('review')

    const [run] = await runs(taskId)
    expect(run!.phases.map((p) => `${p.name}:${p.status}`)).toEqual([
      'plan:succeeded',
      'build:succeeded',
      'verify:succeeded',
    ])
    const resumedBuild = f.calls().find((c) => c.agent === 'builder' && c.resumed === true)
    expect(resumedBuild?.prompt).toBe(
      'The owner answered your question:\n\nFour — Matches the email worker',
    )
  })

  it('waits at the plan gate, and builds once the owner approves the plan', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: { ...PLAN, confidence: 'medium' } }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('released')
    const waiting = await task(taskId)
    expect(waiting).toMatchObject({ state: 'needs_approval', approval: { kind: 'plan' } })
    await answer(waiting.approval!.id, { option_id: 'approve' })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(f.calls().filter((c) => c.agent === 'planner')).toHaveLength(1)
  })

  it('sends the plan back with changes, and gates the revised plan in the same session', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [
        [{ tool: 'save_plan', args: { ...PLAN, confidence: 'medium' } }],
        [{ tool: 'save_plan', args: PLAN }],
      ],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    await f.daemon().runOnce()
    await answer((await task(taskId)).approval!.id, { text: 'Name the delays.' })
    expect(await f.daemon().runOnce()).toBe('review')
    const planners = f.calls().filter((c) => c.agent === 'planner')
    expect(planners.map((c) => c.resumed)).toEqual([false, true])
    expect(planners[1]!.prompt).toContain('Name the delays.')
    const [run] = await runs(taskId)
    expect(run!.phases.filter((p) => p.name === 'plan')).toHaveLength(1)
  })

  it('asks before an out-of-plan edit, and makes it once the owner allows it', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [
        [
          { edit: 'src/http.ts', content: 'export {}\n' },
          {
            tool: 'request_approval',
            args: {
              kind: 'out_of_plan',
              question: 'The retry needs the HTTP client.',
              files: ['src/http.ts'],
            },
          },
        ],
        [
          { edit: 'src/http.ts', content: 'export const client = {}\n' },
          ...builds('export const delays = [1, 2, 4]\n'),
        ],
      ],
      verifier: [[report('pass')]],
    })
    await f.daemon().runOnce()
    const waiting = await task(taskId)
    expect(waiting.approval?.kind).toBe('out_of_plan')
    await answer(waiting.approval!.id, { option_id: 'allow' })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(
      execFileSync('git', ['-C', target.remote, 'show', 'board/PAY-1-r1:src/http.ts'], {
        encoding: 'utf8',
      }),
    ).toContain('client')
  })

  it('ends a builder that will not stop after its question, and marks its phase interrupted', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[ASK, { stubborn: true }], builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })
    const started = Date.now()
    expect(await f.daemon().runOnce()).toBe('released')
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(f.calls().some((c) => c.denied === 'mcp__board__log_step')).toBe(true)

    await answer((await task(taskId)).approval!.id, { option_id: 'a' })
    expect(await f.daemon().runOnce()).toBe('review')
    const build = await db
      .selectFrom('phases')
      .select('interrupted')
      .where('name', '=', 'build')
      .executeTakeFirstOrThrow()
    expect(build.interrupted).toBe(true)
  })

  it('cleans up the worktree of a run cancelled while it waits', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[ASK]],
    })
    await f.daemon().runOnce()
    const [run] = await runs(taskId)
    const worktree = join(f.home, 'worktrees', run!.id)
    expect(existsSync(worktree)).toBe(true)
    await api('POST', `/api/tasks/${taskId}/actions/cancel`)
    expect(await f.daemon().runOnce()).toBe('cleaned')
    expect(existsSync(worktree)).toBe(false)
    expect(await state(taskId)).toBe('failed')
  })
})
