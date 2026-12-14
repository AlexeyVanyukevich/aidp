import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { nodeProgram } from '../../fake/programs.js'
import {
  useScenarioBoard,
  PLAN,
  api,
  approvedTask,
  builds,
  clock,
  daemon,
  db,
  report,
  runs,
  state,
  target,
} from './harness.js'

useScenarioBoard(import.meta.filename)

interface EventJson {
  type: string
  tool: string | null
  target: string | null
  status: string | null
}

interface CostJson {
  totals: { usage: { input: number } }
  byPhase: unknown[]
}

describe('a delivery run end to end', () => {
  // AC2 of AIDP-298: a runner without the GitHub CLI pushes the branch and stops in Review with no
  // pull request. A program named gh is put first on PATH meanwhile, logging every call: nothing
  // may fall back to a bare `gh`.
  it('without gh, pushes the branch and stops in Review with no pull request', async () => {
    const taskId = await approvedTask()
    const dir = mkdtempSync(join(tmpdir(), 'gh-on-path-'))
    nodeProgram(dir, 'gh', fileURLToPath(new URL('../../fake/fake-gh.ts', import.meta.url)))
    const log = join(dir, 'gh.log')
    const savedPath = process.env.PATH
    const savedLog = process.env.FAKE_GH_LOG
    process.env.PATH = `${dir}${delimiter}${savedPath ?? ''}`
    process.env.FAKE_GH_LOG = log
    try {
      const ran = await daemon(
        {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [
            [
              { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
              { commit: 'back off' },
            ],
          ],
          verifier: [[report('pass')]],
        },
        {},
        false,
      ).runOnce()

      expect(ran).toBe('review')
      expect(await state(taskId)).toBe('review')
      const [run] = await runs(taskId)
      expect(run).toMatchObject({
        status: 'succeeded',
        pr_number: null,
        branch: 'board/PAY-1-r1',
      })
      expect(
        execFileSync('git', ['-C', target.remote, 'show', 'board/PAY-1-r1:src/retry.ts'], {
          encoding: 'utf8',
        }),
      ).toContain('[1, 2, 4]')
      expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe('')
    } finally {
      process.env.PATH = savedPath
      if (savedLog === undefined) delete process.env.FAKE_GH_LOG
      else process.env.FAKE_GH_LOG = savedLog
    }
  })

  it('goes from an approved spec to a pull request, with every step on the card', async () => {
    const taskId = await approvedTask()
    const ran = await daemon({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [
        [
          { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
          { commit: 'back off' },
        ],
      ],
      verifier: [[report('pass')]],
    }).runOnce()

    expect(ran).toBe('review')
    expect(await state(taskId)).toBe('review')
    const [run] = await runs(taskId)
    expect(run).toMatchObject({ status: 'succeeded', pr_number: 7, branch: 'board/PAY-1-r1' })
    // A pull request review runs only when the owner asks for one (AC8).
    expect(
      await db.selectFrom('helps').select('id').where('decision', '=', 'pull_request').execute(),
    ).toEqual([])
    expect(run!.phases.map((p) => `${p.name}:${p.status}`)).toEqual([
      'plan:succeeded',
      'build:succeeded',
      'verify:succeeded',
    ])
    expect(
      execFileSync('git', ['-C', target.remote, 'show', 'board/PAY-1-r1:src/retry.ts'], {
        encoding: 'utf8',
      }),
    ).toContain('[1, 2, 4]')

    const { events } = await api<{ events: EventJson[] }>(
      'GET',
      `/api/runs/${run!.id}/events?limit=1000`,
    )
    expect(
      events.some(
        (e) => e.type === 'tool_call' && e.tool === 'Edit' && e.target === 'src/retry.ts',
      ),
    ).toBe(true)
    expect(events.some((e) => e.tool === 'test_command' && e.status === 'ok')).toBe(true)
    const costs = await api<CostJson>('GET', `/api/tasks/${taskId}/costs`)
    expect(costs.totals.usage.input).toBeGreaterThan(0)
    expect(costs.byPhase).toHaveLength(3)
  })

  // AC1: a test command that outlasts the phases' tokens still delivers its events.
  it('delivers the test command’s event and the run’s end when the tests take six minutes', async () => {
    const taskId = await approvedTask()
    try {
      await daemon(
        {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [
            [
              { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
              { commit: 'back off' },
            ],
          ],
          verifier: [[report('pass')]],
        },
        {
          runTests: async () => {
            clock.offsetMs += 6 * 60_000
            return {
              exitCode: 0,
              timedOut: false,
              output: '',
              truncated: false,
              durationMs: 360_000,
              stopped: false,
            }
          },
        },
      ).runOnce()
    } finally {
      clock.offsetMs = 0
    }

    expect(await state(taskId)).toBe('review')
    const [run] = await runs(taskId)
    expect(run).toMatchObject({ status: 'succeeded' })
    const { events } = await api<{ events: EventJson[] }>(
      'GET',
      `/api/runs/${run!.id}/events?limit=1000`,
    )
    expect(events.some((e) => e.tool === 'test_command' && e.status === 'ok')).toBe(true)
    expect(events.some((e) => e.type === 'run_end')).toBe(true)
  })

  it('refuses an edit outside the plan and keeps it out of the branch', async () => {
    const taskId = await approvedTask()
    await daemon({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [
        [
          { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
          { edit: 'src/unplanned.ts', content: 'export {}\n' },
          { commit: 'back off' },
        ],
      ],
      verifier: [[report('pass')]],
    }).runOnce()
    expect(await state(taskId)).toBe('review')
    const files = execFileSync(
      'git',
      ['-C', target.remote, 'ls-tree', '-r', '--name-only', 'board/PAY-1-r1'],
      { encoding: 'utf8' },
    )
    expect(files).not.toContain('src/unplanned.ts')
  })

  it('fails after three failed verifications, with three builds on the card', async () => {
    const taskId = await approvedTask()
    await daemon({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [
        [{ edit: 'src/retry.ts', content: 'export const delays = [1]\n' }, { commit: 'try 1' }],
        [{ edit: 'src/retry.ts', content: 'export const delays = [1, 2]\n' }, { commit: 'try 2' }],
        [
          { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 3]\n' },
          { commit: 'try 3' },
        ],
      ],
      verifier: [[report('fail')]],
    }).runOnce()
    expect(await state(taskId)).toBe('failed')
    const [run] = await runs(taskId)
    expect(run).toMatchObject({
      status: 'failed',
      failure_reason: 'verify failed on attempt 3, after 3 Verify runs: AC1',
      fix_loops: 2,
    })
  })

  it('stops a run the owner cancels, within a heartbeat', async () => {
    const taskId = await approvedTask()
    const running = daemon({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[{ sleep: 30_000 }]],
      verifier: [[report('pass')]],
    }).runOnce()
    while ((await runs(taskId))[0]?.current_phase !== 'build') {
      await new Promise((done) => setTimeout(done, 100))
    }
    await api('POST', `/api/tasks/${taskId}/actions/cancel`)
    await running
    expect(await state(taskId)).toBe('failed')
    const [run] = await runs(taskId)
    expect(run!.status).toBe('cancelled')
  })
})
