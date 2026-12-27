import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  closeTestDb,
  getTestDb,
  githubOf,
  resetDb,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { seedQueuedRun, seedRunningRun } from './fixtures.js'
import { FAILURE_CAUSES } from '../../src/shared/vocabulary.js'
import { PrPoller } from '../../src/modules/runs/pr-poller.js'
import { Sweeper } from '../../src/modules/runs/sweeper.js'

let app: FastifyInstance
let now = new Date('2026-12-20T10:00:00Z')
const auth = { authorization: `Bearer ${TEST_RUNNER_KEY}` }
const db = () => getTestDb()

beforeAll(async () => {
  app = await buildTestApp({ clock: () => now })
})
beforeEach(async () => {
  await resetDb()
  now = new Date('2026-12-20T10:00:00Z')
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const act = (taskId: string, action: string) =>
  app.inject({ method: 'POST', url: `/api/tasks/${taskId}/actions/${action}` })
const run = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
const rows = (runId: string) =>
  db()
    .selectFrom('run_failures')
    .selectAll()
    .where('run_id', '=', runId)
    .orderBy('created_at')
    .execute()

function event(runId: string, type: string, payload: Record<string, unknown>, extra = {}) {
  return {
    id: crypto.randomUUID(),
    run_id: runId,
    phase_id: null,
    ts: now.toISOString(),
    type,
    agent: null,
    model: null,
    tool: null,
    target: null,
    status: null,
    duration_ms: null,
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    payload,
    ...extra,
  }
}
const runFailure = (runId: string, payload: Record<string, unknown>, extra = {}) =>
  event(runId, 'tool_call', payload, { tool: 'run_failure', ...extra })

async function running(overrides: { projectId: string; number: number } | undefined = undefined) {
  const seeded = await seedRunningRun(db(), overrides)
  const { token } = (
    await app.inject({
      method: 'POST',
      url: `/api/runner/runs/${seeded.runId}/tokens`,
      headers: auth,
    })
  ).json()
  const send = (events: unknown[]) =>
    app.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers: { authorization: `Bearer ${token as string}` },
      payload: { events },
    })
  return { ...seeded, send }
}

describe('the run_failures table', () => {
  it('AC1: lists the 19 causes and stores a known one but not another', async () => {
    expect([...FAILURE_CAUSES]).toEqual([
      'phase_failed',
      'verify_failed',
      'attempt_limit',
      'no_commit',
      'no_change',
      'test_command',
      'files_gate',
      'base_conflict',
      'build_stopped',
      'git_step',
      'start_failed',
      'board_refused',
      'worktree_gone',
      'pr_closed',
      'cancelled',
      'runner_lost',
      'runner_removed',
      'member_removed',
      'other',
    ])
    const { runId } = await seedQueuedRun(db())
    const insert = (cause: string) =>
      db()
        .insertInto('run_failures')
        .values({ run_id: runId, final: false, cause: cause as 'other', reason: 'r' })
        .execute()
    await expect(insert('no_commit')).resolves.toBeDefined()
    await expect(insert('bogus')).rejects.toThrow()
  })
})

describe('a run_end and a run_failure event', () => {
  it('AC2: a failed run_end with a failure writes one final row, once', async () => {
    const { runId, phaseId, send } = await running()
    const failure = {
      cause: 'attempt_limit',
      stage: 'verify',
      phase: 'verify',
      attempt: 3,
      phase_id: phaseId,
      reason: 'verify failed on attempt 3, criteria AC1',
      detail: { criteria: ['AC1'] },
    }
    const end = event(runId, 'run_end', { outcome: 'failed', reason: 'x', failure })
    expect((await send([end])).statusCode).toBe(200)
    expect((await send([end])).statusCode).toBe(200)
    expect(await rows(runId)).toEqual([
      expect.objectContaining({
        final: true,
        cause: 'attempt_limit',
        stage: 'verify',
        phase: 'verify',
        attempt: 3,
        phase_id: phaseId,
        reason: failure.reason,
        detail: { criteria: ['AC1'] },
        event_id: end.id,
      }),
    ])
    expect((await run(runId)).failure_reason).toBe(failure.reason)
  })

  it('AC3: falls back to other, refuses a bad cause or phase, and keeps a round non-final', async () => {
    const first = await running()
    await first.send([event(first.runId, 'run_end', { outcome: 'failed', reason: 'boom' })])
    expect(await rows(first.runId)).toEqual([
      expect.objectContaining({ final: true, cause: 'other', reason: 'boom' }),
    ])

    const other = await running({ projectId: first.projectId, number: 2 })
    const { runId, send } = other
    const good = { stage: 'tests', phase: 'build', attempt: 1, phase_id: null, reason: 'r' }
    const bogus = await send([runFailure(runId, { ...good, cause: 'bogus', detail: null })])
    expect(bogus.statusCode).toBe(400)
    expect(bogus.json().error).toBe('validation_error')
    const foreign = await send([
      runFailure(runId, { ...good, cause: 'test_command', phase_id: first.phaseId, detail: null }),
    ])
    expect(foreign.statusCode).toBe(400)
    expect(foreign.json().error).toBe('validation_error')
    expect(await rows(runId)).toEqual([])

    expect(
      (await send([runFailure(runId, { ...good, cause: 'test_command', detail: null })]))
        .statusCode,
    ).toBe(200)
    expect(await rows(runId)).toEqual([
      expect.objectContaining({ final: false, cause: 'test_command' }),
    ])
    expect((await run(runId)).status).toBe('running')
  })

  it('AC4: a cancelled running run is ended by its run_end with one row', async () => {
    const { runId, taskId, send } = await running()
    await db().updateTable('tasks').set({ state: 'running' }).where('id', '=', taskId).execute()
    expect((await act(taskId, 'cancel')).statusCode).toBe(200)
    expect(await rows(runId)).toEqual([])
    await send([
      event(runId, 'run_end', { outcome: 'cancelled', reason: 'cancelled by the owner' }),
    ])
    expect(await rows(runId)).toEqual([
      expect.objectContaining({
        final: true,
        cause: 'cancelled',
        reason: 'cancelled by the owner',
      }),
    ])
  })

  it.each([
    ['a drafted end with no spec', 'drafted', 'phase_failed', 'the spec-writer saved no spec'],
    [
      'a suggested end on a spec run',
      'suggested',
      'other',
      'the run ended with the outcome suggested',
    ],
  ])('AC4: %s becomes a failed run with one final row', async (_name, outcome, cause, reason) => {
    const { runId, taskId, send } = await running()
    await db().updateTable('runs').set({ kind: 'spec' }).where('id', '=', runId).execute()
    await db().updateTable('tasks').set({ state: 'spec_draft' }).where('id', '=', taskId).execute()
    await send([event(runId, 'run_end', { outcome })])
    expect(await rows(runId)).toEqual([expect.objectContaining({ final: true, cause, reason })])
    expect(await run(runId)).toMatchObject({ status: 'failed', failure_reason: reason })
  })
})

describe('the server ends a run itself', () => {
  it('AC4: a queued run cancelled by the owner has one final cancelled row', async () => {
    const { runId, taskId } = await seedQueuedRun(db())
    await act(taskId, 'cancel')
    const [row] = await rows(runId)
    expect(await rows(runId)).toHaveLength(1)
    expect(row).toMatchObject({ final: true, cause: 'cancelled' })
    expect((await run(runId)).failure_reason).toBe(row!.reason)
  })

  it.each(['paused', 'blocked'] as const)(
    'AC4: a %s run cancelled by the owner has one final row',
    async (status) => {
      const { runId, taskId } = await seedRunningRun(db())
      await db().updateTable('runs').set({ status }).where('id', '=', runId).execute()
      await act(taskId, 'cancel')
      const [row] = await rows(runId)
      expect(await rows(runId)).toHaveLength(1)
      expect(row).toMatchObject({ final: true, cause: 'cancelled' })
      expect((await run(runId)).failure_reason).toBe(row!.reason)
    },
  )

  it('AC4: a pull request closed behind the poller leaves one final pr_closed row', async () => {
    const { runId, taskId } = await seedQueuedRun(db(), { state: 'review' })
    await db()
      .updateTable('runs')
      .set({ status: 'succeeded', pr_number: 7, pr_url: 'https://github.com/owner/pay/pull/7' })
      .where('id', '=', runId)
      .execute()
    const github = githubOf(
      null,
      async () =>
        new Response(JSON.stringify({ state: 'closed', merged: false, head: { ref: 'b' } })),
    )
    await new PrPoller(db(), github, { warn: () => undefined }).tick()
    expect(await rows(runId)).toEqual([
      expect.objectContaining({ final: true, cause: 'pr_closed' }),
    ])
    expect((await run(runId)).failure_reason).toBe((await rows(runId))[0]!.reason)
    expect(taskId).toBeDefined()
  })
})

describe('the sweeper', () => {
  it('AC5: writes a non-final runner_lost row for a lost delivery run and none for an ideas run', async () => {
    const { runId } = await seedRunningRun(db())
    await db().updateTable('runs').set({ last_heartbeat_at: now }).where('id', '=', runId).execute()
    const project = await db().selectFrom('projects').select('id').executeTakeFirstOrThrow()
    const ideas = await db()
      .insertInto('runs')
      .values({
        kind: 'ideas',
        number: 1,
        status: 'running',
        project_id: project.id,
        last_heartbeat_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const sweeper = new Sweeper(db(), () => now, 60_000, { warn: () => undefined })
    await sweeper.tick()
    now = new Date(now.getTime() + 60_000 + 31_000)
    await sweeper.tick()
    expect((await run(runId)).status).toBe('blocked')
    expect(await rows(runId)).toEqual([
      expect.objectContaining({
        final: false,
        cause: 'runner_lost',
        stage: 'build',
        reason: 'the runner was lost',
      }),
    ])
    expect((await run(ideas.id)).status).toBe('failed')
    expect(await rows(ideas.id)).toEqual([])
  })
})

async function addRun(taskId: string, number: number, createdAt: Date, status = 'failed') {
  return db()
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'delivery',
      number,
      spec_version: 1,
      status: status as 'failed',
      created_at: createdAt,
      failure_reason: status === 'failed' ? `reason ${number}` : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
}

const row = (
  runId: string,
  cause: 'no_commit' | 'test_command',
  final: boolean,
  at: string,
  extra = {},
) =>
  db()
    .insertInto('run_failures')
    .values({
      run_id: runId,
      final,
      cause,
      reason: `${cause} reason`,
      created_at: new Date(at),
      ...extra,
    })
    .execute()

describe('what the board shows of a failure', () => {
  it('AC11: the runs endpoint carries each run’s own rows, in order', async () => {
    const { taskId, runId, phaseId } = await seedRunningRun(db())
    await db()
      .updateTable('runs')
      .set({ created_at: new Date('2026-12-01T00:00:00Z'), status: 'failed' })
      .where('id', '=', runId)
      .execute()
    await row(runId, 'no_commit', true, '2026-12-01T01:00:00Z')
    const later = await addRun(taskId, 2, new Date('2026-12-02T00:00:00Z'))
    await row(later.id, 'test_command', false, '2026-12-02T01:00:00Z', {
      stage: 'tests',
      phase: 'build',
      attempt: 1,
      phase_id: phaseId,
      detail: JSON.stringify({ command: 'npm test' }),
    })
    await row(later.id, 'no_commit', true, '2026-12-02T02:00:00Z')
    const old = await addRun(taskId, 3, new Date('2026-12-03T00:00:00Z'))
    const response = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/runs` })
    const byId = new Map(
      (response.json() as { id: string; failures: unknown[] }[]).map((r) => [r.id, r.failures]),
    )
    expect(byId.get(runId)).toEqual([expect.objectContaining({ final: true, cause: 'no_commit' })])
    expect(byId.get(later.id)).toEqual([
      {
        id: expect.any(String),
        final: false,
        stage: 'tests',
        phase: 'build',
        phase_id: phaseId,
        attempt: 1,
        cause: 'test_command',
        reason: 'test_command reason',
        detail: { command: 'npm test' },
        created_at: '2026-12-02T01:00:00.000Z',
      },
      expect.objectContaining({ final: true, cause: 'no_commit', detail: null }),
    ])
    expect(byId.get(old.id)).toEqual([])
  })

  it('AC12: a Failed card carries its failure and its tile the cause', async () => {
    const withRow = await seedRunningRun(db())
    await db()
      .updateTable('runs')
      .set({ status: 'failed', failure_reason: 'old text' })
      .where('id', '=', withRow.runId)
      .execute()
    await db()
      .updateTable('tasks')
      .set({ state: 'failed' })
      .where('id', '=', withRow.taskId)
      .execute()
    await row(withRow.runId, 'no_commit', true, '2026-12-01T01:00:00Z', {
      stage: 'tests',
      phase: 'build',
      attempt: 3,
    })

    const without = await seedRunningRun(db(), { projectId: withRow.projectId, number: 2 })
    await db()
      .updateTable('runs')
      .set({ status: 'failed', failure_reason: 'plain text' })
      .where('id', '=', without.runId)
      .execute()
    await db()
      .updateTable('tasks')
      .set({ state: 'failed' })
      .where('id', '=', without.taskId)
      .execute()

    const live = await seedRunningRun(db(), { projectId: withRow.projectId, number: 3 })

    const card = async (id: string) =>
      (await app.inject({ method: 'GET', url: `/api/tasks/${id}` })).json()
    expect((await card(withRow.taskId)).failure).toEqual({
      cause: 'no_commit',
      reason: 'no_commit reason',
      stage: 'tests',
      phase: 'build',
      attempt: 3,
    })
    expect((await card(without.taskId)).failure).toEqual({
      cause: 'other',
      reason: 'plain text',
      stage: null,
      phase: null,
      attempt: null,
    })
    expect((await card(live.taskId)).failure).toBeNull()

    const project = await db().selectFrom('projects').select('key').executeTakeFirstOrThrow()
    const board = (
      await app.inject({ method: 'GET', url: `/api/projects/${project.key}/tasks` })
    ).json()
    const tiles = (board.tasks ?? board) as { id: string; failure_cause: string | null }[]
    const cause = (id: string) => tiles.find((t) => t.id === id)?.failure_cause
    expect(cause(withRow.taskId)).toBe('no_commit')
    expect(cause(without.taskId)).toBe('other')
    expect(cause(live.taskId)).toBeNull()
  })
})
