import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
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
  github,
  isolatedEnv,
  report,
  runs,
  setBoardProject,
  state,
  target,
} from './harness.js'

useScenarioBoard(import.meta.filename)
// These scenarios are run by the daemon() of the board's own project, PAY.
beforeEach(() => setBoardProject('PAY'))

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
    // Nor may the daemon read a token from this machine's own environment.
    const savedToken = process.env.BOARD_GITHUB_TOKEN
    process.env.BOARD_GITHUB_TOKEN = 'ghp_of_this_machine'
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
      expect(github.sent).toEqual([])
    } finally {
      if (savedToken === undefined) delete process.env.BOARD_GITHUB_TOKEN
      else process.env.BOARD_GITHUB_TOKEN = savedToken
      process.env.PATH = savedPath
      if (savedLog === undefined) delete process.env.FAKE_GH_LOG
      else process.env.FAKE_GH_LOG = savedLog
    }
  })

  const delivers = () => ({
    planner: [[{ tool: 'save_plan', args: PLAN }]],
    builder: [builds('export const delays = [1, 2, 4]\n')],
    verifier: [[report('pass')]],
  })

  it('with BOARD_GITHUB_TOKEN and no gh, opens the pull request over the REST API', async () => {
    const taskId = await approvedTask()
    const env = { ...isolatedEnv(), BOARD_GITHUB_TOKEN: 'ghp_of_the_runner' }
    expect(await daemon(delivers(), { env }, false).runOnce()).toBe('review')
    expect(await state(taskId)).toBe('review')
    const [run] = await runs(taskId)
    expect(run).toMatchObject({ status: 'succeeded', pr_number: 7 })
    expect(await db.selectFrom('runs').select('pr_url').executeTakeFirst()).toEqual({
      pr_url: 'https://github.com/owner/pay/pull/7',
    })
    const created = github.sent.find((call) => call.method === 'POST')
    expect(created).toMatchObject({
      path: '/repos/owner/pay/pulls',
      authorization: 'Bearer ghp_of_the_runner',
      body: { head: 'board/PAY-1-r1', base: 'main' },
    })
  })

  it('with neither a token nor gh, blocks a continuing run naming both fixes', async () => {
    const taskId = await approvedTask()
    expect(await daemon(delivers()).runOnce()).toBe('review')
    await api('POST', `/api/tasks/${taskId}/actions/send-back`, { note: 'back off longer' })

    expect(await daemon(delivers(), {}, false).runOnce()).toBe('released')

    const blocked = await db
      .selectFrom('events')
      .select('payload')
      .where('type', '=', 'error')
      .executeTakeFirstOrThrow()
    expect(blocked.payload).toMatchObject({ cause: 'step_failed', command: 'gh pr view' })
    const { output } = blocked.payload as { output: string }
    expect(output).toContain('BOARD_GITHUB_TOKEN')
    expect(output).toContain('install gh')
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
              sleptMs: 0,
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
    const failures = await db
      .selectFrom('run_failures')
      .select(['final', 'cause', 'stage', 'phase', 'attempt', 'reason'])
      .orderBy('created_at')
      .execute()
    expect(failures.map((f) => [f.final, f.cause, f.attempt])).toEqual([
      [false, 'verify_failed', 1],
      [false, 'verify_failed', 2],
      [true, 'attempt_limit', 3],
    ])
    expect(failures.at(-1)).toMatchObject({ stage: 'verify', phase: 'verify' })
    expect(failures.at(-1)?.reason).toBe(run?.failure_reason)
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
