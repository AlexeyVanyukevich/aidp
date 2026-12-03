import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { buildApp } from '../../../server/src/app.js'
import { createDb } from '../../../server/src/db/client.js'
import { runMigrations } from '../../../server/src/db/migrate.js'
import type { Database } from '../../../server/src/db/schema.js'
import { BoardApi } from '../../src/api.js'
import { Daemon } from '../../src/daemon.js'
import type { KeepAwake } from '../../src/keep-awake.js'
import { Sweeper } from '../../../server/src/modules/runs/sweeper.js'
import { loadRunnerConfig } from '../../src/config.js'
import { pushToMain, targetRepository, useTestGitIdentity } from './target-repo.js'

const RUNNER_KEY = 'r'.repeat(40)
const FAKE_CLAUDE = join(import.meta.dirname, '../fake/fake-claude')
const FAKE_GH = join(import.meta.dirname, '../fake/fake-gh')
const SPEC = `## Requirements
1. R1 – Retries back off
## Acceptance criteria
- AC1 (R1): Given a failure Then it retries after 1, 2 and 4 seconds
## Open questions
`
const PLAN = {
  summary: 'One step',
  confidence: 'high',
  steps: [{ title: 'Delays', requirements: ['R1'], files: ['src/retry.ts'] }],
  checks: [{ criterion: 'AC1', how: 'read the delays' }],
}
const report = (status: 'pass' | 'fail') => ({
  tool: 'save_report',
  args: { summary: status, criteria: [{ id: 'AC1', status, evidence: 'src/retry.ts' }] },
})

let container: StartedPostgreSqlContainer
let db: Kysely<Database>
let app: FastifyInstance
let base: string
let target: { remote: string; repo: string }
/** The server's clock runs ahead of real time by this much; a test moves it, then resets it. */
let clockOffsetMs = 0

beforeAll(async () => {
  useTestGitIdentity()
  container = await new PostgreSqlContainer('postgres:16-alpine').start()
  db = createDb(container.getConnectionUri())
  await runMigrations(db)
  app = await buildApp({
    db,
    clock: () => new Date(Date.now() + clockOffsetMs),
    config: {
      databaseUrl: container.getConnectionUri(),
      port: 0,
      host: '127.0.0.1',
      allowedHosts: ['127.0.0.1', 'localhost'],
      runnerKey: RUNNER_KEY,
      logLevel: 'silent',
      prPollMs: 180_000,
      claimWaitMs: 0,
      sweepMs: 60_000,
    },
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://127.0.0.1:${address.port}`
}, 120_000)

afterAll(async () => {
  await app?.close()
  await db?.destroy()
  await container?.stop()
})

beforeEach(async () => {
  await sql`truncate table events, phases, artifacts, approval_requests, run_tokens, runs, specs, tasks, projects, prices restart identity cascade`.execute(
    db,
  )
  target = targetRepository()
  // The setup scenarios write a marker the fake builder's `git add -A` would otherwise commit.
  pushToMain(target.repo, { '.gitignore': 'setup.marker\n' }, 'ignore the setup marker')
  const pay = await db
    .insertInto('projects')
    .values({
      key: 'PAY',
      name: 'Payments',
      repo_path: target.repo,
      github_repo: 'owner/pay',
      base_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('project_test_commands')
    .values({
      project_id: pay.id,
      name: 'tests',
      command: 'test -f src/retry.ts',
      is_default: true,
    })
    .execute()
})

/** The few response fields these scenarios read. */
interface RunJson {
  id: string
  status: string
  pr_number: number | null
  branch: string | null
  failure_reason: string | null
  fix_loops: number
  current_phase: string | null
  phases: { name: string; status: string; interrupted: boolean }[]
}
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

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return (await response.json()) as T
}

const runs = (taskId: string) => api<RunJson[]>('GET', `/api/tasks/${taskId}/runs`)

/** A task with an approved spec and a queued run, as the owner leaves it. */
async function approvedTask(title = 'Back off retries'): Promise<string> {
  const task = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title })
  const spec = await api<{ id: string }>('POST', `/api/tasks/${task.id}/specs`, { body_md: SPEC })
  await api('POST', `/api/specs/${spec.id}/approve`)
  return task.id
}

/** No scenario daemon starts a real caffeinate: only the keep-awake test does. */
const NO_HOLD: KeepAwake = { take: () => () => {} }

function daemon(script: object, overrides: ConstructorParameters<typeof Daemon>[1] = {}): Daemon {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-'))
  const scriptPath = join(dir, 'script.json')
  writeFileSync(scriptPath, JSON.stringify(script))
  process.env.FAKE_CLAUDE_SCRIPT = scriptPath
  return new Daemon(
    loadRunnerConfig({
      RUNNER_KEY,
      BOARD_URL: base,
      RUNNER_ID: 'test-runner',
      CLAUDE_BIN: FAKE_CLAUDE,
      GH_BIN: FAKE_GH,
      BOARD_HOME: join(dir, 'home'),
      CLAIM_WAIT_MS: '1',
      HEARTBEAT_MS: '200',
      TEST_TIMEOUT_MS: '60000',
    }),
    { keepAwake: NO_HOLD, ...overrides },
  )
}

const state = async (taskId: string) =>
  (await api<{ state: string }>('GET', `/api/tasks/${taskId}`)).state

describe('a delivery run end to end', () => {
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
            clockOffsetMs += 6 * 60_000
            return {
              exitCode: 0,
              timedOut: false,
              output: '',
              truncated: false,
              durationMs: 360_000,
            }
          },
        },
      ).runOnce()
    } finally {
      clockOffsetMs = 0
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

// ── Slice 2: pauses, blocks and resumes ─────────────────────────────────────────────────────

const BOARD_CLI = join(import.meta.dirname, '../../bin/board-cli')
const builds = (content: string, message = 'back off') => [
  { edit: 'src/retry.ts', content },
  { commit: message },
]
const ASK = {
  tool: 'request_approval',
  args: {
    question: 'How many retries?',
    options: [
      { id: 'a', label: 'Three' },
      { id: 'b', label: 'Four', impact: 'Matches the email worker' },
    ],
    recommendation: 'b',
  },
}

/**
 * Daemons that share one home and one script, so a later one resumes what an earlier one left.
 * `child()` runs one as its own process, which a test can kill or stop.
 */
function fleet(script: object, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-'))
  const scriptPath = join(dir, 'script.json')
  const log = join(dir, 'claude.log')
  writeFileSync(scriptPath, JSON.stringify(script))
  writeFileSync(log, '')
  const vars: Record<string, string> = {
    RUNNER_KEY,
    BOARD_URL: base,
    RUNNER_ID: 'test-runner',
    CLAUDE_BIN: FAKE_CLAUDE,
    GH_BIN: FAKE_GH,
    BOARD_HOME: join(dir, 'home'),
    CLAIM_WAIT_MS: '1',
    HEARTBEAT_MS: '200',
    TEST_TIMEOUT_MS: '60000',
    PAUSE_GRACE_MS: '400',
    STOP_GRACE_MS: '400',
    MARKER_POLL_MS: '50',
    ...env,
  }
  process.env.FAKE_CLAUDE_SCRIPT = scriptPath
  process.env.FAKE_CLAUDE_LOG = log
  const children: ChildProcess[] = []
  return {
    home: join(dir, 'home'),
    daemon: () => new Daemon(loadRunnerConfig(vars), { keepAwake: NO_HOLD }),
    daemonWith: (env: Record<string, string>, overrides: ConstructorParameters<typeof Daemon>[1]) =>
      new Daemon(loadRunnerConfig({ ...vars, ...env }), { keepAwake: NO_HOLD, ...overrides }),
    child: () => {
      // Its own process group: board-cli runs the daemon under tsx, as a child process, and a
      // runner dies only when the whole group does.
      const child = spawn(BOARD_CLI, ['daemon'], {
        env: { ...process.env, ...vars, CLAIM_WAIT_MS: '200' },
        stdio: process.env.SCENARIO_DEBUG ? 'inherit' : 'ignore',
        detached: true,
      })
      children.push(child)
      return {
        kill: (signal: NodeJS.Signals) => process.kill(-child.pid!, signal),
        exited: () =>
          child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise((done) => child.once('exit', done)),
      }
    },
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map(
          (l) =>
            JSON.parse(l) as { agent: string; resumed?: boolean; prompt?: string; denied?: string },
        ),
    stopAll: () =>
      children.forEach((c) => {
        try {
          process.kill(-c.pid!, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }),
  }
}

const task = (taskId: string) =>
  api<{
    state: string
    approval: { id: string; kind: string } | null
    block: { cause: string; stage: string; command?: string } | null
  }>('GET', `/api/tasks/${taskId}`)
const answer = (approvalId: string, body: object) =>
  api('POST', `/api/approvals/${approvalId}/answer`, body)
async function until(check: () => Promise<boolean>, what: string, ms = 20_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 100))
  }
}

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
    await until(async () => (await runs(taskId))[0]?.current_phase === 'build', 'Build to start')
    await new Promise((done) => setTimeout(done, 1_000)) // the fake is sleeping in Build
    child.kill('SIGKILL')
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
    f.stopAll()
  })

  it('blocks a run when its daemon is stopped, and finishes it on Resume', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[{ sleep: 60_000 }], [report('pass')]],
    })
    const child = f.child()
    await until(async () => (await runs(taskId))[0]?.current_phase === 'verify', 'Verify to start')
    await new Promise((done) => setTimeout(done, 1_000))
    child.kill('SIGTERM')
    await child.exited()
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'runner_stopped', stage: 'verify' },
    })

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')
    f.stopAll()
  })
})

// Slice 3: a spec run, from Draft spec to Spec review (spec §5), on Opus's recordings.
const DESCRIPTION = 'Retry failed webhooks, backing off between tries.'
const QUESTIONS = {
  tool: 'request_approval',
  args: {
    kind: 'questions',
    questions: [
      {
        question: 'How many retries?',
        options: [{ id: 'three', label: 'Three' }],
        recommendation: 'three',
      },
      { question: 'Which errors?' },
    ],
  },
}
const SAVE = { tool: 'save_spec', args: { body_md: SPEC } }

/** A Backlog task with a description, its Draft spec pressed. */
async function draftingTask(title = 'Back off retries'): Promise<string> {
  const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
    title,
    description_md: DESCRIPTION,
  })
  await api('POST', `/api/tasks/${created.id}/actions/draft-spec`)
  return created.id
}
const versions = (taskId: string) =>
  api<{ version: number; status: string }[]>('GET', `/api/tasks/${taskId}/specs`)

describe('a spec run end to end', () => {
  it('asks a batch, takes the answers, saves, and leaves the card in Spec review', async () => {
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })

    expect(await f.daemon().runOnce()).toBe('released')
    const waiting = await task(taskId)
    expect(waiting).toMatchObject({ state: 'needs_approval', approval: { kind: 'questions' } })
    await answer(waiting.approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('drafted')

    expect(await state(taskId)).toBe('spec_review')
    expect(await versions(taskId)).toEqual([
      expect.objectContaining({ version: 1, status: 'draft' }),
    ])
    const [run] = await runs(taskId)
    expect(run).toMatchObject({ status: 'succeeded', branch: null })
    expect(run!.phases.map((p) => `${p.name}:${p.status}`)).toEqual(['spec:succeeded'])
    const calls = f.calls().filter((c) => c.agent === 'spec-writer')
    expect(calls.map((c) => c.resumed)).toEqual([false, true])
    expect(calls[0]?.prompt).toContain(`<description>\n${DESCRIPTION}\n</description>`)
    expect(calls[1]?.prompt).toContain('1. How many retries?')
    expect(existsSync(join(f.home, 'worktrees', run!.id))).toBe(false)
  })

  it('checks out a linked project for the spec-writer, and removes it when the run ends', async () => {
    const zlc = targetRepository()
    const [pay] = await db.selectFrom('projects').select('id').where('key', '=', 'PAY').execute()
    const linked = await db
      .insertInto('projects')
      .values({
        key: 'ZLC',
        name: 'Zellige',
        repo_path: zlc.repo,
        github_repo: 'owner/zellige',
        base_branch: 'main',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('project_test_commands')
      .values({ project_id: linked.id, name: 'tests', command: 'true', is_default: true })
      .execute()
    await db
      .insertInto('project_links')
      .values({ project_id: pay!.id, linked_project_id: linked.id, note: 'the component kit' })
      .execute()
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[SAVE]] })

    expect(await f.daemon().runOnce()).toBe('drafted')

    const [run] = await runs(taskId)
    const checkout = join(f.home, 'worktrees', `${run!.id}-linked`, 'ZLC')
    const [call] = f.calls().filter((c) => c.agent === 'spec-writer')
    expect(call?.prompt).toContain('<linked_projects>')
    expect(call?.prompt).toContain(checkout)
    expect(existsSync(checkout)).toBe(false)
    expect(existsSync(join(f.home, 'worktrees', `${run!.id}-linked`))).toBe(false)
    expect(
      execFileSync('git', ['-C', zlc.repo, 'worktree', 'list'], { encoding: 'utf8' }),
    ).not.toContain(checkout)
  })

  it('AC1, AC6, AC12: a resume reads the base as it is now, and says what moved', async () => {
    await db.updateTable('projects').set({ setup_command: 'true' }).execute()
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })
    const sha = () =>
      execFileSync('git', ['-C', target.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const before = sha()

    expect(await f.daemon().runOnce()).toBe('released')
    pushToMain(target.repo, { 'src/retry.ts': 'export const delays = [1]\n' }, 'retry moves')
    const after = sha()
    await answer((await task(taskId)).approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('drafted')

    const calls = f.calls().filter((c) => c.agent === 'spec-writer')
    expect(calls[0]?.prompt).toContain(`<base branch="main" commit="${before}"/>`)
    const resumed = calls[1]?.prompt ?? ''
    expect(resumed.startsWith('The base branch moved')).toBe(true)
    expect(resumed).toContain(`at ${before}; it is now at ${after}, 1 commit later.`)
    expect(resumed).toContain('src/retry.ts')
    expect(resumed).toContain(
      'save the spec again with save_spec if it changes.\n\nThe owner answered',
    )
    expect(resumed).toContain('1. How many retries?')
    const setups = (await eventsOf('tool_call')).filter((e) => e.tool === 'setup_command')
    expect(setups).toHaveLength(2)
  })

  it('AC4: a resume remakes the checkouts from the current links', async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'flag-')), 'block')
    await db
      .updateTable('projects')
      .set({ setup_command: `[ ! -f ${flag} ]` })
      .execute()
    const [pay] = await db.selectFrom('projects').select('id').where('key', '=', 'PAY').execute()
    const link = async (key: string, note: string) => {
      const repo = targetRepository()
      const row = await db
        .insertInto('projects')
        .values({
          key,
          name: key,
          repo_path: repo.repo,
          github_repo: `owner/${key.toLowerCase()}`,
          base_branch: 'main',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await db
        .insertInto('project_test_commands')
        .values({ project_id: row.id, name: 'tests', command: 'true', is_default: true })
        .execute()
      await db
        .insertInto('project_links')
        .values({ project_id: pay!.id, linked_project_id: row.id, note })
        .execute()
      return repo
    }
    const zlc = await link('ZLC', 'the component kit')
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })
    expect(await f.daemon().runOnce()).toBe('released')
    const [run] = await runs(taskId)
    const linkedDir = join(f.home, 'worktrees', `${run!.id}-linked`)
    rmSync(join(linkedDir, 'ZLC'), { recursive: true, force: true })
    const chr = await link('CHR', 'the conventions')
    // The refresh fails in setup, after it remade the checkouts: the block shows them.
    writeFileSync(flag, '')
    await answer((await task(taskId)).approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('released')

    const listed = JSON.parse(
      readFileSync(join(f.home, 'runs', run!.id, 'linked.json'), 'utf8'),
    ) as { key: string; path: string }[]
    expect(listed.map((c) => c.key).sort()).toEqual(['CHR', 'ZLC'])
    for (const c of listed) {
      expect(existsSync(c.path)).toBe(true)
      expect(execFileSync('git', ['-C', c.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).toBe(
        execFileSync(
          'git',
          ['-C', c.key === 'CHR' ? chr.repo : zlc.repo, 'rev-parse', 'origin/main'],
          {
            encoding: 'utf8',
          },
        ),
      )
    }
  })

  it('redrafts the latest version with the owner’s note', async () => {
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
      title: 'Back off retries',
      description_md: DESCRIPTION,
    })
    await api('POST', `/api/tasks/${created.id}/specs`, { body_md: SPEC })
    await api('POST', `/api/tasks/${created.id}/actions/redraft`, { note: 'Say how long to wait.' })
    const f = fleet({ 'spec-writer': [[SAVE]] })

    expect(await f.daemon().runOnce()).toBe('drafted')

    const [call] = f.calls()
    expect(call?.prompt).toContain('<spec version="1">')
    expect(call?.prompt).toContain('<note>\nSay how long to wait.\n</note>')
    expect(await state(created.id)).toBe('spec_review')
    expect((await versions(created.id)).map((v) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'superseded'],
    ])
  })

  it('returns its card to Backlog, saying why, when the spec-writer saves nothing', async () => {
    const taskId = await draftingTask()
    expect(
      await fleet({ 'spec-writer': [[]] })
        .daemon()
        .runOnce(),
    ).toBe('drafted')
    expect(
      await api<{ state: string; draft_failure: string | null }>('GET', `/api/tasks/${taskId}`),
    ).toMatchObject({ state: 'backlog', draft_failure: 'the spec-writer saved no spec' })
  })

  it('is blocked when its daemon is stopped, and drafts on Resume in the same phase', async () => {
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[{ sleep: 60_000 }], [SAVE]] })
    const child = f.child()
    await until(async () => (await runs(taskId))[0]?.current_phase === 'spec', 'the Spec phase')
    await new Promise((done) => setTimeout(done, 1_000))
    child.kill('SIGTERM')
    await child.exited()
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'runner_stopped', stage: 'spec' },
    })

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('drafted')
    expect(await state(taskId)).toBe('spec_review')
    expect((await runs(taskId))[0]!.phases).toHaveLength(1)
    f.stopAll()
  })
})

// ── The project's setup command ─────────────────────────────────────────────────────────────

const setSetup = (command: string | null) =>
  db.updateTable('projects').set({ setup_command: command }).execute()
/** What the run sent as events of one kind. */
const eventsOf = async (type: string) =>
  db
    .selectFrom('events')
    .select(['tool', 'status', 'payload'])
    .where('type', '=', type as 'error')
    .orderBy('ts')
    .execute()
/** Writes a marker, and notes in the claude log that it was there: whatever claude logs after. */
const WRITES_MARKER = 'touch setup.marker && echo "setup $(ls setup.marker)" >> "$FAKE_CLAUDE_LOG"'
const rawLog = (f: { home: string }) => readFileSync(join(f.home, '..', 'claude.log'), 'utf8')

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
    await setSetup(`[ -f ${flag} ] && exit 0; echo boom-line; exit 1`)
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

  it('kills a setup command that outlives the timeout, and blocks the run', async () => {
    await setSetup('echo started; sleep 30')
    const taskId = await approvedTask()
    const f = fleet({ planner: [[{ tool: 'save_plan', args: PLAN }]] }, { TEST_TIMEOUT_MS: '500' })
    expect(await f.daemon().runOnce()).toBe('released')
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed', stage: 'prepare' },
    })
    const sent = (await eventsOf('tool_call')).find((e) => e.tool === 'setup_command')
    expect(sent).toMatchObject({ status: 'error', payload: { timed_out: true } })
    expect(f.calls()).toHaveLength(0)
  })
})
/** A task whose builder asked and is paused, with its worktree on disk. */
async function pausedOnQuestion(f: ReturnType<typeof fleet>, title = 'Back off retries') {
  const taskId = await approvedTask(title)
  expect(await f.daemon().runOnce()).toBe('released')
  const waiting = await task(taskId)
  return { taskId, approvalId: waiting.approval!.id }
}

interface HelpJson {
  id: string
  mode: string
  status: string
  reason: string | null
  result: Record<string, unknown> | null
}
const helpsOf = (taskId: string) => api<HelpJson[]>('GET', `/api/tasks/${taskId}/helps`)
const askHelp = (approvalId: string, body: object) =>
  api<HelpJson>('POST', `/api/approvals/${approvalId}/helps`, body)
/** Sets every project to suggest a batch one question at a time, as these scenarios expect. */
async function suggestOneAtATime(): Promise<void> {
  for (const project of await api<{ key: string }[]>('GET', '/api/projects'))
    await api('PATCH', `/api/projects/${project.key}`, { batch_suggest: 'one' })
}

const SUGGESTION = {
  tool: 'save_help_result',
  args: { option_id: 'b', reasoning: 'It matches the email worker.', unsure: 'The load.' },
}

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

// ── Decision helps on the help lane ─────────────────────────────────────────────────────────

/** A Backlog task, where Mark done is offered and so is its check. */
async function backlogTask(title: string, budget_usd?: number): Promise<string> {
  const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
    title,
    ...(budget_usd === undefined ? {} : { budget_usd }),
  })
  return created.id
}
async function askCheck(taskId: string): Promise<void> {
  const help = await api<HelpJson>('POST', `/api/tasks/${taskId}/helps`, {
    decision: 'mark_done',
    mode: 'check',
  })
  expect(help.status).toBe('queued')
}

describe('decision helps on the help lane', () => {
  it('shares the three slots with question helps: the fourth waits (AC38)', async () => {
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
    const slow = { helper: [[{ sleep: 2500 }]] }
    const f = fleet({
      byTitle: {
        Alpha: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[BATCH], builds('export const delays = [1]\n')],
          ...slow,
        },
        Gamma: slow,
        Delta: slow,
      },
    })
    const { taskId, approvalId } = await pausedOnQuestion(f, 'Alpha')
    await suggestOneAtATime()
    for (const question_index of [0, 1])
      await askHelp(approvalId, { mode: 'suggest', question_index })
    const decided = [await backlogTask('Gamma'), await backlogTask('Delta')]
    for (const id of decided) await askCheck(id)
    const all = async () => (await Promise.all([taskId, ...decided].map(helpsOf))).flat()

    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(
      async () => (await all()).filter((h) => h.status === 'running').length === 3,
      'three running helps',
    )
    expect((await all()).filter((h) => h.status === 'queued')).toHaveLength(1)

    await until(
      async () => (await all()).every((h) => h.status === 'failed'),
      'every help to end',
      30_000,
    )
    stop.abort()
    await loop
  }, 60_000)

  it('starts the helper with the task’s budget as its spending limit (AC44)', async () => {
    const f = fleet({ byTitle: { Budgeted: { helper: [[]] } } })
    const taskId = await backlogTask('Budgeted', 2)
    await askCheck(taskId)
    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await helpsOf(taskId))[0]?.status === 'failed', 'the help to end')
    stop.abort()
    await loop

    const calls = rawLog(f)
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { agent?: string; max_budget_usd?: string })
    // The helper that saved nothing is asked once more, under the same limit.
    expect(calls.filter((call) => call.agent === 'helper')).toEqual([
      expect.objectContaining({ max_budget_usd: '2' }),
      expect.objectContaining({ max_budget_usd: '2' }),
    ])
  })
})

// ── A help that ends without saving its result ────────────────────────────────────────────────

const CHECK_RESULT = {
  tool: 'save_help_result',
  args: {
    checked_against: 'description',
    produced: 'nothing was produced',
    unfinished: [],
    unsure: 'Nothing.',
  },
}
const NOT_SAVED_REASON = 'the helper ended without saving a result, even when asked to save'

/** A board api that counts the helps' heartbeat calls, and lets a test fail them. */
class CountingApi extends BoardApi {
  heartbeats = 0
  failing = false
  override helpHeartbeat(runnerId: string, helpIds: string[]) {
    this.heartbeats += 1
    if (this.failing) return Promise.reject(new Error('the board cannot be reached'))
    return super.helpHeartbeat(runnerId, helpIds)
  }
}

/**
 * Carries the queued helps with `daemon` until `finished`, then lets the help loop end. Aborting
 * `stop` earlier is the daemon shutting down while a help runs.
 */
async function carry(
  daemon: Daemon,
  finished: () => Promise<boolean>,
  stop: AbortController = new AbortController(),
) {
  const loop = daemon.helpLoop(stop.signal)
  await until(finished, 'the help to end', 30_000)
  // What the runner sends after the Help phase closes, such as its failure, takes a moment.
  await new Promise((done) => setTimeout(done, 600))
  stop.abort()
  await loop
}
const helperCalls = (f: ReturnType<typeof fleet>) => f.calls().filter((c) => c.agent === 'helper')
const phaseEnds = async () => (await eventsOf('phase_end')).length

describe('a help that ends without saving its result', () => {
  it('asks the same session once to save, for a question help (AC2)', async () => {
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[ASK], builds('export const delays = [1, 2, 4, 8]\n')],
      helper: [[], [SUGGESTION]],
    })
    const { taskId, approvalId } = await pausedOnQuestion(f)
    await askHelp(approvalId, { mode: 'suggest' })
    await carry(f.daemon(), async () => (await helpsOf(taskId))[0]?.status === 'succeeded')
    const calls = helperCalls(f)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.resumed).toBe(false)
    expect(calls[1]!.resumed).toBe(true)
    expect(calls[1]!.prompt).toContain('Nothing was saved')
    expect(calls[1]!.prompt).toContain('save_help_result')
    expect((await helpsOf(taskId))[0]).toMatchObject({
      status: 'succeeded',
      result: { mode: 'suggest', option_id: 'b' },
    })
    // One session: the phase's start and its end name the same one.
    const start = (await eventsOf('phase_start')).filter((e) => 'session_id' in e.payload)
    const end = (await eventsOf('phase_end')).at(-1)!
    expect(start.at(-1)!.payload.session_id).toBe(end.payload.session_id)
  })

  it('asks a decision help once too (AC3)', async () => {
    const f = fleet({ byTitle: { Resumed: { helper: [[], [CHECK_RESULT]] } } })
    const taskId = await backlogTask('Resumed')
    await askCheck(taskId)
    await carry(f.daemon(), async () => (await helpsOf(taskId))[0]?.status === 'succeeded')
    const calls = helperCalls(f)
    expect(calls.map((c) => c.resumed)).toEqual([false, true])
    expect(calls[1]!.prompt).toContain('save_help_result')
  })

  it('starts one process when the first saves (AC4)', async () => {
    const f = fleet({ byTitle: { Saves: { helper: [[CHECK_RESULT], [CHECK_RESULT]] } } })
    const taskId = await backlogTask('Saves')
    await askCheck(taskId)
    await carry(f.daemon(), async () => (await helpsOf(taskId))[0]?.status === 'succeeded')
    expect(helperCalls(f)).toHaveLength(1)
  })

  it('fails with its own reason when the resumed process does not save either (AC5)', async () => {
    const f = fleet({ byTitle: { Silent: { helper: [[], []] } } })
    const taskId = await backlogTask('Silent')
    await askCheck(taskId)
    await carry(f.daemon(), async () => (await helpsOf(taskId))[0]?.status === 'failed')
    expect(helperCalls(f)).toHaveLength(2)
    expect((await helpsOf(taskId))[0]).toMatchObject({ status: 'failed', reason: NOT_SAVED_REASON })
  })

  it('resumes although a marker from before was in the run directory (AC8)', async () => {
    const f = fleet({ byTitle: { Marked: { helper: [[], [CHECK_RESULT]] } } })
    const taskId = await backlogTask('Marked')
    await askCheck(taskId)
    const [help] = await helpsOf(taskId)
    mkdirSync(join(f.home, 'helps', help!.id), { recursive: true })
    writeFileSync(join(f.home, 'helps', help!.id, 'help-saved'), '')
    await carry(f.daemon(), async () => (await helpsOf(taskId))[0]?.status === 'succeeded')
    expect(helperCalls(f).map((c) => c.resumed)).toEqual([false, true])
  })

  const longHeartbeat = { HEARTBEAT_MS: '600000' }
  const cases: {
    name: string
    title: string
    env: Record<string, string>
    script: object[][]
    /** What the test does to the board, or to the daemon, while the first process runs. */
    during?: 'stop' | 'done' | 'shutdown'
    failCheck?: boolean
    heartbeats: number | 'any'
    status: string
    reason: string | null
  }[] = [
    {
      name: 'the first process ends with an error result (AC6)',
      title: 'Errors',
      env: {},
      script: [[{ exit: 1 }]],
      heartbeats: 'any',
      status: 'failed',
      reason: 'the helper ended with an error',
    },
    {
      name: 'the board stops the help through the background heartbeat (AC6)',
      title: 'Background',
      env: { HEARTBEAT_MS: '200' },
      script: [[{ sleep: 8000 }]],
      during: 'stop',
      heartbeats: 'any',
      status: 'stopped',
      reason: null,
    },
    {
      name: 'the daemon shuts down while the first process runs (AC6)',
      title: 'Shutdown',
      env: longHeartbeat,
      script: [[{ sleep: 8000 }]],
      during: 'shutdown',
      heartbeats: 0,
      status: 'failed',
      reason: 'the runner stopped',
    },
    {
      name: 'the board stops the help before the stop check (AC7)',
      title: 'Checked',
      env: longHeartbeat,
      script: [[{ sleep: 1500 }]],
      during: 'stop',
      heartbeats: 1,
      status: 'stopped',
      reason: null,
    },
    {
      name: 'a decision help whose save is stale, and whose session ends well (AC7)',
      title: 'Stale',
      env: longHeartbeat,
      script: [[{ sleep: 1500 }, CHECK_RESULT]],
      during: 'done',
      heartbeats: 1,
      status: 'stopped',
      reason: null,
    },
    {
      name: 'the stop check cannot reach the board (AC7)',
      title: 'Unreachable',
      env: longHeartbeat,
      script: [[]],
      failCheck: true,
      heartbeats: 1,
      status: 'failed',
      reason: 'the helper ended without saving a result',
    },
  ]
  it.each(cases)(
    'starts no second process when $name',
    async (row) => {
      const f = fleet(
        { byTitle: { [row.title]: { helper: [...row.script, [CHECK_RESULT]] } } },
        row.env,
      )
      const taskId = await backlogTask(row.title)
      await askCheck(taskId)
      const api = new CountingApi(base, RUNNER_KEY)
      api.failing = row.failCheck === true
      const before = await phaseEnds()
      const stop = new AbortController()
      const doing = (async () => {
        if (row.during === undefined) return
        await until(async () => f.calls().some((c) => c.agent === 'helper'), 'the helper to start')
        if (row.during === 'shutdown') stop.abort()
        else if (row.during === 'stop')
          await db
            .updateTable('helps')
            .set({ status: 'stopped' })
            .where('status', '=', 'running')
            .execute()
        else await db.updateTable('tasks').set({ state: 'done' }).execute()
      })()
      await carry(f.daemonWith({}, { api }), async () => (await phaseEnds()) > before, stop)
      await doing
      expect(helperCalls(f)).toHaveLength(1)
      if (row.heartbeats !== 'any') expect(api.heartbeats).toBe(row.heartbeats)
      // The board's list leaves a stopped help out, so the table is read.
      const stored = await db.selectFrom('helps').select(['status', 'reason']).execute()
      expect(stored).toEqual([{ status: row.status, reason: row.reason }])
    },
    60_000,
  )
})

// ── A run whose worktree was lost ───────────────────────────────────────────────────────────

describe('a run whose worktree is lost while it waits', () => {
  /** A delivery run blocked on a push the remote refuses once: its commits are on the branch. */
  async function blockedAtPush() {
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
    const [run] = await runs(taskId)
    const worktree = join(f.home, 'worktrees', run!.id)
    return { taskId, f, worktree }
  }
  const loseWorktree = (worktree: string) =>
    execFileSync('git', ['-C', target.repo, 'worktree', 'remove', '--force', worktree])
  const logLines = (home: string) =>
    readFileSync(join(home, 'worktree-removals.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { action: string; caller: string; result: string })

  it('AC20: is re-created on its branch at the branch’s tip, and the run reaches review', async () => {
    await setSetup(WRITES_MARKER)
    const { taskId, f, worktree } = await blockedAtPush()
    const setupsBefore = (await eventsOf('tool_call')).filter((e) => e.tool === 'setup_command')
    loseWorktree(worktree)
    expect(existsSync(worktree)).toBe(false)

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')

    const events = await eventsOf('tool_call')
    expect(events.filter((e) => e.tool === 'setup_command')).toHaveLength(setupsBefore.length + 1)
    expect(events.find((e) => e.tool === 'recreate_worktree')).toMatchObject({
      status: 'ok',
      payload: { result: 'recreated', branch: 'board/PAY-1-r1' },
    })
    expect(logLines(f.home).find((l) => l.action === 'recreate')).toMatchObject({
      caller: 'delivery_resume',
      result: 'recreated',
    })
    expect(await state(taskId)).toBe('review')
  })

  it('AC22: fails the run when the branch is gone too', async () => {
    const { taskId, f, worktree } = await blockedAtPush()
    loseWorktree(worktree)
    execFileSync('git', ['-C', target.repo, 'branch', '-D', 'board/PAY-1-r1'])

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('failed')

    const [run] = await runs(taskId)
    expect(run).toMatchObject({
      status: 'failed',
      failure_reason: "the run's worktree and its branch board/PAY-1-r1 are gone",
    })
    expect(logLines(f.home).find((l) => l.action === 'recreate')).toMatchObject({
      result: 'failed',
    })
    expect((await eventsOf('tool_call')).find((e) => e.tool === 'recreate_worktree')).toMatchObject(
      {
        status: 'error',
        payload: { result: 'failed' },
      },
    )
  })

  it('AC25: a spec run gets a detached worktree of origin/main again and goes on', async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'flag-')), 'broken')
    await setSetup(`[ ! -f ${flag} ]`)
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })
    expect(await f.daemon().runOnce()).toBe('released')
    const [run] = await runs(taskId)
    const worktree = join(f.home, 'worktrees', run!.id)
    loseWorktree(worktree)
    // Setup fails once the worktree is back, so the run stays blocked with it on disk.
    writeFileSync(flag, '')
    await answer((await task(taskId)).approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('released')

    const tip = execFileSync('git', ['-C', target.repo, 'rev-parse', 'origin/main'], {
      encoding: 'utf8',
    }).trim()
    expect(
      execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    ).toBe(tip)
    expect(
      execFileSync('git', ['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('HEAD')
    expect((await eventsOf('tool_call')).find((e) => e.tool === 'recreate_worktree')).toMatchObject(
      {
        status: 'ok',
      },
    )
    expect(logLines(f.home).find((l) => l.action === 'recreate')).toMatchObject({
      caller: 'draft_resume',
      result: 'recreated',
    })

    rmSync(flag)
    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('drafted')
    f.stopAll()
  })
})

// AIDP-54: the branch is tested on the base as it stands, and what arrives later is recorded.
describe('a base that moves during the run', () => {
  /** A script that pushes one commit to the target's main, as another developer would. */
  const pushesToBase = (file: string) => {
    const script = join(mkdtempSync(join(tmpdir(), 'mover-')), 'push.sh')
    writeFileSync(
      script,
      `set -e\ncd ${target.repo}\necho moved > ${file}\ngit add -A\ngit commit -q -m "base adds ${file}"\ngit push -q origin HEAD:main\n`,
    )
    return { bash: `sh ${script}` }
  }
  const runDirOf = async (f: { home: string }, taskId: string) => {
    const [run] = await runs(taskId)
    return join(f.home, 'runs', run!.id)
  }

  it('AC20: tests the branch rebased onto a commit that reached the base during Build', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [
        [
          { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
          { commit: 'back off' },
          pushesToBase('moved-in-build.txt'),
        ],
      ],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(await state(taskId)).toBe('review')

    const rebases = (await eventsOf('tool_call')).filter((e) => e.tool === 'base_rebase')
    expect(rebases).toEqual([expect.objectContaining({ status: 'ok' })])
    const files = execFileSync(
      'git',
      ['-C', target.remote, 'ls-tree', '-r', '--name-only', 'board/PAY-1-r1'],
      { encoding: 'utf8' },
    )
    expect(files).toContain('moved-in-build.txt')
    const tip = execFileSync('git', ['-C', target.repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    expect(readFileSync(join(await runDirOf(f, taskId), 'tested-base.txt'), 'utf8')).toBe(tip)
    expect(existsSync(join(await runDirOf(f, taskId), 'untested-commits.json'))).toBe(false)
  })

  it('AC20: lists a commit that reached the base during Verify as not tested, and pushes anyway', async () => {
    const taskId = await approvedTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[pushesToBase('moved-in-verify.txt'), report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(await state(taskId)).toBe('review')

    const untested = JSON.parse(
      readFileSync(join(await runDirOf(f, taskId), 'untested-commits.json'), 'utf8'),
    ) as { sha: string; subject: string }[]
    expect(untested.map((c) => c.subject)).toEqual(['base adds moved-in-verify.txt'])
    const checks = (await eventsOf('tool_call')).filter((e) => e.tool === 'base_check')
    expect(checks).toEqual([expect.objectContaining({ status: 'error' })])
    expect(
      execFileSync('git', ['-C', target.remote, 'ls-remote', target.remote, 'board/PAY-1-r1'], {
        encoding: 'utf8',
      }),
    ).toContain('refs/heads/board/PAY-1-r1')
  })
})

// A title run: a read-only phase beside whatever else the runner carries, and never a move.
const SUGGEST = {
  tool: 'suggest_title',
  args: { title: 'Back off webhook retries', reason: 'names the retry delays in src/retry.ts' },
}

describe('a title run end to end', () => {
  interface TitleTask {
    state: string
    title: string
    title_suggestion: { status: string; title?: string; reason?: string } | null
  }
  const titleTask = (id: string) => api<TitleTask>('GET', `/api/tasks/${id}`)
  const backlogTask = async () =>
    (await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title: 'Retries' })).id
  const titleRunOf = async (taskId: string) => (await runs(taskId))[0]!

  it('suggests a title, leaves the card where it was, and removes the worktree', async () => {
    const taskId = await backlogTask()
    await api('POST', `/api/tasks/${taskId}/actions/rephrase-title`)
    const f = fleet({ 'title-writer': [[SUGGEST]] })
    expect(await f.daemon().runTitleOnce()).toBe('suggested')

    expect(await titleTask(taskId)).toMatchObject({
      state: 'backlog',
      title: 'Retries',
      title_suggestion: {
        status: 'ready',
        title: 'Back off webhook retries',
        reason: 'names the retry delays in src/retry.ts',
      },
    })
    const run = await titleRunOf(taskId)
    expect(run).toMatchObject({ status: 'succeeded' })
    expect(run.phases.map((p) => `${p.name}:${p.status}`)).toEqual(['title:succeeded'])
    expect(existsSync(join(f.home, 'worktrees', run.id))).toBe(false)
    const [call] = f.calls().filter((c) => c.agent === 'title-writer')
    expect(call!.prompt).toContain('<task id="PAY-1" phase="title"')
    expect(call!.prompt).toContain('Call suggest_title, then reply with one sentence.')
  })

  it('fails a run whose agent suggested nothing', async () => {
    const taskId = await backlogTask()
    await api('POST', `/api/tasks/${taskId}/actions/rephrase-title`)
    await fleet({ 'title-writer': [[]] })
      .daemon()
      .runTitleOnce()
    expect(await titleRunOf(taskId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the title agent suggested no title',
    })
    expect(await titleTask(taskId)).toMatchObject({
      state: 'backlog',
      title_suggestion: { status: 'failed', reason: 'the title agent suggested no title' },
    })
  })

  it('stops within a heartbeat when the owner presses Stop', async () => {
    const taskId = await backlogTask()
    await api('POST', `/api/tasks/${taskId}/actions/rephrase-title`)
    const running = fleet({ 'title-writer': [[{ sleep: 30_000 }]] })
      .daemon()
      .runTitleOnce()
    await until(async () => (await titleRunOf(taskId)).current_phase === 'title', 'the Title phase')
    await api('POST', `/api/tasks/${taskId}/actions/stop-title`)
    expect(await running).toBe('cancelled')
    expect(await titleRunOf(taskId)).toMatchObject({ status: 'cancelled' })
    expect(await titleTask(taskId)).toMatchObject({ state: 'backlog', title_suggestion: null })
  })

  it('starts while another task’s delivery run is in progress', async () => {
    const deliveryTask = await approvedTask()
    const taskId = await backlogTask()
    const f = fleet({
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [[{ sleep: 4_000 }, ...builds('export const delays = [1, 2, 4]\n')]],
      verifier: [[report('pass')]],
      'title-writer': [[SUGGEST]],
    })
    const delivery = f.daemon().runOnce()
    await until(async () => (await runs(deliveryTask))[0]?.current_phase === 'build', 'Build')
    await api('POST', `/api/tasks/${taskId}/actions/rephrase-title`)
    expect(await f.daemon().runTitleOnce()).toBe('suggested')
    // The title run finished while Build was still asleep.
    expect((await runs(deliveryTask))[0]).toMatchObject({
      status: 'running',
      current_phase: 'build',
    })
    expect(await delivery).toBe('review')
  })

  it('fails a run whose daemon is stopped, and moves nothing', async () => {
    const taskId = await backlogTask()
    await api('POST', `/api/tasks/${taskId}/actions/rephrase-title`)
    const f = fleet({ 'title-writer': [[{ sleep: 60_000 }]] })
    const child = f.child()
    await until(async () => (await titleRunOf(taskId)).current_phase === 'title', 'the Title phase')
    await new Promise((done) => setTimeout(done, 1_000))
    child.kill('SIGTERM')
    await child.exited()
    expect(await titleRunOf(taskId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the runner stopped',
      phases: [{ name: 'title', status: 'failed', interrupted: true }],
    })
    expect((await titleTask(taskId)).state).toBe('backlog')
    f.stopAll()
  })
})

// A rephrase run: the title lane's read-only machinery, suggesting a description, never a move.
const SAVE_SUGGESTION = {
  tool: 'save_suggestion',
  args: {
    body_md: 'Retry failed webhook deliveries with delays of 1, 2 and 4 seconds (src/retry.ts).',
  },
}

describe('a rephrase run end to end', () => {
  interface RephraseTask {
    state: string
    description_md: string
    rephrase: {
      status: string
      failure_reason: string | null
      suggestion: { body_md: string; stale: boolean } | null
    } | null
  }
  const rephraseTask = (id: string) => api<RephraseTask>('GET', `/api/tasks/${id}`)
  const backlogTask = async () =>
    (
      await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
        title: 'Retries',
        description_md: 'Retry webhooks.',
      })
    ).id
  const rephraseRunOf = async (taskId: string) => (await runs(taskId))[0]!
  const queue = (taskId: string) => api('POST', `/api/tasks/${taskId}/actions/rephrase`)

  it('suggests a description, leaves the card and the text, and removes the worktree', async () => {
    const taskId = await backlogTask()
    await queue(taskId)
    const f = fleet({ rephraser: [[SAVE_SUGGESTION]] })
    expect(await f.daemon().runTitleOnce()).toBe('suggested')

    expect(await rephraseTask(taskId)).toMatchObject({
      state: 'backlog',
      description_md: 'Retry webhooks.',
      rephrase: {
        status: 'succeeded',
        suggestion: { body_md: SAVE_SUGGESTION.args.body_md, stale: false },
      },
    })
    const run = await rephraseRunOf(taskId)
    expect(run).toMatchObject({ status: 'succeeded', branch: null })
    expect(run.phases.map((p) => `${p.name}:${p.status}`)).toEqual(['rephrase:succeeded'])
    expect(existsSync(join(f.home, 'worktrees', run.id))).toBe(false)
    const [call] = f.calls().filter((c) => c.agent === 'rephraser')
    expect(call!.prompt).toContain('<task id="PAY-1" phase="rephrase"')
    expect(call!.prompt).toContain('Retry webhooks.')
    expect(call!.prompt).toContain('Call save_suggestion, then reply with one sentence.')
  })

  it('fails a run whose agent saved nothing', async () => {
    const taskId = await backlogTask()
    await queue(taskId)
    await fleet({ rephraser: [[]] })
      .daemon()
      .runTitleOnce()
    expect(await rephraseRunOf(taskId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the rephraser saved no suggestion',
    })
    expect(await rephraseTask(taskId)).toMatchObject({
      state: 'backlog',
      rephrase: { status: 'failed', failure_reason: 'the rephraser saved no suggestion' },
    })
  })

  it('stops within a heartbeat when the owner cancels it', async () => {
    const taskId = await backlogTask()
    await queue(taskId)
    const running = fleet({ rephraser: [[{ sleep: 30_000 }]] })
      .daemon()
      .runTitleOnce()
    await until(
      async () => (await rephraseRunOf(taskId)).current_phase === 'rephrase',
      'the Rephrase phase',
    )
    await api('POST', `/api/tasks/${taskId}/actions/cancel-rephrase`)
    expect(await running).toBe('cancelled')
    expect(await rephraseRunOf(taskId)).toMatchObject({
      status: 'cancelled',
      phases: [{ name: 'rephrase', status: 'failed', interrupted: true }],
    })
    expect(await rephraseTask(taskId)).toMatchObject({ state: 'backlog' })
  })

  it('fails, and does not block, when a git step fails', async () => {
    const taskId = await backlogTask()
    await db
      .updateTable('projects')
      .set({ base_branch: 'no-such-branch' })
      .where('key', '=', 'PAY')
      .execute()
    await queue(taskId)
    expect(
      await fleet({ rephraser: [[SAVE_SUGGESTION]] })
        .daemon()
        .runTitleOnce(),
    ).toBe('failed')
    const run = await rephraseRunOf(taskId)
    expect(run).toMatchObject({ status: 'failed' })
    expect(run.failure_reason).toContain('the rephrase run could not go on')
    expect((await rephraseTask(taskId)).state).toBe('backlog')
  })

  it('fails a run whose daemon is stopped, and moves nothing', async () => {
    const taskId = await backlogTask()
    await queue(taskId)
    const f = fleet({ rephraser: [[{ sleep: 60_000 }]] })
    const child = f.child()
    await until(
      async () => (await rephraseRunOf(taskId)).current_phase === 'rephrase',
      'the Rephrase phase',
    )
    await new Promise((done) => setTimeout(done, 1_000))
    child.kill('SIGTERM')
    await child.exited()
    expect(await rephraseRunOf(taskId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the runner stopped',
      phases: [{ name: 'rephrase', status: 'failed', interrupted: true }],
    })
    expect((await rephraseTask(taskId)).state).toBe('backlog')
    f.stopAll()
  })
})

describe('helps across a restart on moved code', () => {
  it('fails a running help, queues a claimed one again and carries a handed-on resume out', async () => {
    const f = fleet({
      byTitle: {
        Alpha: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[ASK], builds('export const delays = [1]\n')],
          helper: [[{ sleep: 20_000 }], [SUGGESTION]],
        },
        Beta: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[ASK], builds('export const delays = [2]\n')],
          verifier: [[report('pass')]],
        },
      },
    })
    const { taskId: alpha, approvalId: alphaApproval } = await pausedOnQuestion(f, 'Alpha')
    await suggestOneAtATime()
    const beta = await pausedOnQuestion(f, 'Beta')

    let code = 'v1'
    const statuses: number[] = []
    const old = f.daemonWith(
      { CLAIM_WAIT_MS: '4000' },
      {
        fingerprint: () => code,
        exit: (status) => void statuses.push(status),
        settle: async () => undefined,
      },
    )
    const first = await askHelp(alphaApproval, { mode: 'explain' })
    const stop = new AbortController()
    const loop = old.loop(stop.signal)
    await until(
      async () => f.calls().some((c) => c.agent === 'helper'),
      'the helper process to start',
    )

    // The code moves; then a second help and the owner's answer to Beta arrive together.
    code = 'v2'
    const second = await askHelp(alphaApproval, { mode: 'suggest' })
    await answer(beta.approvalId, { option_id: 'b' })
    await loop

    expect(statuses).toEqual([75])
    const handoff = JSON.parse(readFileSync(join(f.home, 'handoff.json'), 'utf8')) as {
      work: { kind: string }
    }
    expect(handoff.work.kind).toBe('resume')
    const after = await helpsOf(alpha)
    expect(after.find((h) => h.id === first.id)).toMatchObject({
      status: 'failed',
      reason: 'runner restarted',
    })
    expect(after.find((h) => h.id === second.id)?.status).toBe('queued')
    const [alphaRun] = (await runs(alpha)).filter((r) => r.id !== undefined)
    expect(alphaRun!.phases.map((p) => `${p.name}:${p.status}`)).toEqual([
      'plan:succeeded',
      'build:paused',
      'help:failed',
    ])

    // The new daemon carries the resume out unchanged, then claims the queued help as usual.
    const fresh = f.daemonWith({}, {})
    await fresh.takeOverClaim()
    expect(await task(beta.taskId)).toMatchObject({ state: 'review' })
    const stopFresh = new AbortController()
    const helping = fresh.helpLoop(stopFresh.signal)
    await until(
      async () => (await helpsOf(alpha)).find((h) => h.id === second.id)?.status === 'succeeded',
      'the queued help, claimed again',
    )
    stopFresh.abort()
    await helping
  }, 60_000)
})
