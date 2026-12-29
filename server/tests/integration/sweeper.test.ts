import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  closeTestDb,
  createProject,
  createRunner,
  createUser,
  getTestDb,
  resetDb,
  seedRun,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { seedProject, seedQueuedRun, seedRunningRun, seedTask, seedTitleRun } from './fixtures.js'
import { openApproval } from '../../src/modules/approvals/approval.service.js'
import { Sweeper } from '../../src/modules/runs/sweeper.js'

const MIN = 60_000
let now = new Date('2026-10-20T10:00:00Z')
const later = (ms: number) => (now = new Date(now.getTime() + ms))
const quiet = { warn: () => undefined }
let app: FastifyInstance

beforeAll(async () => {
  // The app is here for its bus: the test listens for the notices a sweep sends.
  app = await buildTestApp()
})
beforeEach(async () => {
  await resetDb()
  now = new Date('2026-10-20T10:00:00Z')
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()
const sweeper = () => new Sweeper(db(), () => now, MIN, quiet)
/** The board's stored setting, which the sweeper and the claim read each time. */
const setResume = (value: boolean) =>
  db().updateTable('board_settings').set({ resume_at_reset: value }).execute()
const resuming = async () => {
  await setResume(true)
  return new Sweeper(db(), () => now, MIN, quiet)
}
const state = async (taskId: string) =>
  (
    await db()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
  ).state
const run = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

async function silentRun() {
  const seeded = await seedRunningRun(db())
  await db()
    .updateTable('runs')
    .set({ last_heartbeat_at: now })
    .where('id', '=', seeded.runId)
    .execute()
  return seeded
}

describe('the sweeper', () => {
  it('blocks a run whose runner went silent, pausing its phase as interrupted', async () => {
    const { runId, taskId, phaseId } = await silentRun()
    const sweep = sweeper()
    await sweep.tick() // arms
    later(MIN + 31_000)
    const updated = app.bus.next('task.updated', 2_000)
    await sweep.tick()

    expect(await run(runId)).toMatchObject({
      status: 'blocked',
      block: { cause: 'runner_lost', stage: 'build' },
    })
    expect(await state(taskId)).toBe('blocked')
    const phase = await db()
      .selectFrom('phases')
      .select(['status', 'interrupted'])
      .where('id', '=', phaseId)
      .executeTakeFirstOrThrow()
    expect(phase).toEqual({ status: 'paused', interrupted: true })
    expect(await updated).toEqual({ topic: 'task.updated', taskId })
  })

  it('leaves a run that is still reporting', async () => {
    const { runId } = await silentRun()
    const sweep = sweeper()
    await sweep.tick()
    later(MIN)
    await db().updateTable('runs').set({ last_heartbeat_at: now }).where('id', '=', runId).execute()
    later(MIN)
    await sweep.tick()
    expect((await run(runId)).status).toBe('running')
  })

  it('expires a question left open for 48 hours, blocking the card', async () => {
    const seeded = await seedRunningRun(db())
    const { id } = await db()
      .transaction()
      .execute((trx) =>
        openApproval(
          trx,
          {
            runId: seeded.runId,
            taskId: seeded.taskId,
            phaseId: seeded.phaseId,
            kind: 'question',
            question: 'Which colour?',
            options: [],
          },
          now,
          { recordEvent: true },
        ),
      )
    const sweep = sweeper()
    later(48 * 60 * MIN - MIN)
    await sweep.tick() // arms
    later(MIN)
    await sweep.tick()

    const approval = await db()
      .selectFrom('approval_requests')
      .select('status')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    expect(approval.status).toBe('expired')
    expect(await run(seeded.runId)).toMatchObject({
      status: 'blocked',
      block: { cause: 'approval_expired', stage: 'build' },
    })
    expect(await state(seeded.taskId)).toBe('blocked')
  })

  it('decides nothing on its first tick', async () => {
    const { runId } = await silentRun()
    later(10 * MIN)
    await sweeper().tick()
    expect((await run(runId)).status).toBe('running')
  })

  it('decides nothing on the tick after a sleep, and acts on the next', async () => {
    const { runId } = await silentRun()
    const sweep = sweeper()
    await sweep.tick()
    later(10 * MIN) // the machine slept
    await sweep.tick()
    expect((await run(runId)).status).toBe('running')
    later(MIN)
    await sweep.tick()
    expect((await run(runId)).status).toBe('blocked')
  })
})

describe('the sweeper and a title run', () => {
  it('fails a lost title run, leaves its card and records no block', async () => {
    const project = await seedProject(db())
    const task = await seedTask(db(), project.id, { state: 'spec_draft' })
    const runId = await seedTitleRun(db(), task.id, { status: 'running' })
    const phaseId = crypto.randomUUID()
    await db()
      .insertInto('phases')
      .values({
        id: phaseId,
        run_id: runId,
        name: 'title',
        attempt: 1,
        agent: 'title-writer',
        model: 'sonnet',
        status: 'running',
        started_at: now,
      })
      .execute()
    await db().updateTable('runs').set({ last_heartbeat_at: now }).where('id', '=', runId).execute()
    const sweep = sweeper()
    await sweep.tick()
    later(MIN + 31_000)
    await sweep.tick()

    expect(await run(runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the runner was lost',
      block: null,
      pending: 'cleanup',
    })
    const phase = await db()
      .selectFrom('phases')
      .select('status')
      .where('id', '=', phaseId)
      .executeTakeFirstOrThrow()
    expect(phase.status).toBe('failed')
    expect(await state(task.id)).toBe('spec_draft')
  })
})

describe('resuming a refused run at its limit’s reset (AIDP-14, R5)', () => {
  const auth = { authorization: `Bearer ${TEST_RUNNER_KEY}` }
  const BETWEEN = {
    stage: 'build',
    attempt: 1,
    phase_id: null,
    session: null,
    head: null,
    plan_artifact_id: null,
    failing_report_id: null,
  }
  // One app instance: the setting is read from the database, so a change needs no new instance.
  let app2: FastifyInstance
  beforeAll(async () => {
    app2 = await buildTestApp({ clock: () => now })
  })
  afterAll(async () => {
    await app2.close()
  })

  const event = (runId: string, type: string, payload: Record<string, unknown>) => ({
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
  })

  /** A run refused by a usage limit that resets `resetsInMs` from now, as the runner reports it. */
  async function refused(resume: boolean, resetsInMs: number) {
    await setResume(resume)
    const where = app2
    const seeded = await seedQueuedRun(db())
    await where.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: auth,
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
    const token = (
      await where.inject({
        method: 'POST',
        url: `/api/runner/runs/${seeded.runId}/tokens`,
        headers: auth,
      })
    ).json().token as string
    const resetsAt = new Date(now.getTime() + resetsInMs)
    const response = await where.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        events: [
          event(seeded.runId, 'checkpoint', BETWEEN),
          event(seeded.runId, 'error', {
            blocks: true,
            cause: 'refused',
            stage: 'build',
            refusal: 'usage_limit',
            message: "You've hit your session limit",
            api_status: 429,
            window: 'five_hour',
            resets_at: resetsAt.toISOString(),
          }),
        ],
      },
    })
    expect(response.statusCode).toBe(200)
    return { ...seeded, resetsAt }
  }

  it('AC8: stores resumes_at 60 s after the reset, and resumes at that time as Resume does', async () => {
    const { runId, taskId, resetsAt } = await refused(true, 30 * MIN)
    expect(await run(runId)).toMatchObject({
      status: 'blocked',
      block: { cause: 'refused', resumes_at: new Date(resetsAt.getTime() + 60_000).toISOString() },
    })
    const sweep = await resuming()
    await sweep.tick() // arms
    now = new Date(resetsAt.getTime() + 59_000)
    await sweep.tick()
    expect((await run(runId)).status).toBe('blocked')
    expect(await state(taskId)).toBe('blocked')

    now = new Date(resetsAt.getTime() + 60_000)
    await sweep.tick()
    expect(await run(runId)).toMatchObject({
      status: 'queued',
      pending: 'resume',
      resume_message: 'You were interrupted. Continue from where you stopped.',
      block: null,
    })
    expect(await state(taskId)).toBe('running')
  })

  it('AC8: stores no resumes_at and resumes nothing with the setting off', async () => {
    const { runId, resetsAt } = await refused(false, 30 * MIN)
    expect((await run(runId)).block).not.toHaveProperty('resumes_at')
    const sweep = sweeper()
    await sweep.tick()
    now = new Date(resetsAt.getTime() + 60 * MIN)
    await sweep.tick()
    expect((await run(runId)).status).toBe('blocked')
  })

  it('AC5: follows a change of the stored setting on one app instance, with no restart', async () => {
    const off = await refused(false, 30 * MIN)
    expect((await run(off.runId)).block).not.toHaveProperty('resumes_at')
    // The same instance, the setting now on, another run blocked.
    await resetDb()
    const on = await refused(true, 30 * MIN)
    expect((await run(on.runId)).block).toMatchObject({
      resumes_at: new Date(on.resetsAt.getTime() + 60_000).toISOString(),
    })
    const sweep = new Sweeper(db(), () => now, MIN, quiet)
    await sweep.tick() // arms
    now = new Date(on.resetsAt.getTime() + 59_000)
    await sweep.tick()
    now = new Date(on.resetsAt.getTime() + 60_000)
    await sweep.tick()
    expect((await run(on.runId)).status).toBe('queued')
  })

  it('resumes nothing once the setting is off, even a block stored while it was on', async () => {
    const { runId, resetsAt } = await refused(true, 30 * MIN)
    expect((await run(runId)).block).toHaveProperty('resumes_at')
    await setResume(false)
    const sweep = new Sweeper(db(), () => now, MIN, quiet)
    await sweep.tick()
    now = new Date(resetsAt.getTime() + 5 * MIN)
    await sweep.tick() // re-arms after the gap
    later(MIN)
    await sweep.tick()
    expect((await run(runId)).status).toBe('blocked')
  })

  it('leaves a due run be, without a warning, when its card is not in Blocked', async () => {
    const { runId, taskId, resetsAt } = await refused(true, 30 * MIN)
    // The owner moved the card on before the runner's block arrived.
    await db().updateTable('tasks').set({ state: 'failed' }).where('id', '=', taskId).execute()
    const warnings: string[] = []
    const sweep = new Sweeper(db(), () => now, MIN, { warn: (_obj, msg) => warnings.push(msg) })
    await sweep.tick()
    now = new Date(resetsAt.getTime() + 5 * MIN)
    await sweep.tick() // re-arms after the gap
    later(MIN)
    await sweep.tick()
    later(MIN)
    await sweep.tick()
    expect(warnings).toEqual([])
    expect((await run(runId)).status).toBe('blocked')
    expect(await state(taskId)).toBe('failed')
  })

  it('stores no resumes_at for a reset that is not ahead of the clock', async () => {
    const { runId } = await refused(true, -MIN)
    expect((await run(runId)).block).not.toHaveProperty('resumes_at')
  })

  it('AC8: a run cancelled before the tick is left as cancelled', async () => {
    const { runId, taskId, resetsAt } = await refused(true, 30 * MIN)
    const sweep = await resuming()
    await sweep.tick()
    const cancelled = await app2.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/cancel`,
    })
    expect(cancelled.statusCode).toBe(200)
    const before = await run(runId)
    now = new Date(resetsAt.getTime() + 5 * MIN)
    await sweep.tick()
    expect(await run(runId)).toEqual(before)
    expect(await state(taskId)).toBe('failed')
  })
})

describe('a runner that went offline (AC36)', () => {
  it('publishes the tasks its owner’s queued work waits on', async () => {
    const owner = await createUser('v@x.io')
    const project = await createProject('PAY', owner.id)
    const runner = await createRunner(owner.id)
    await db()
      .updateTable('runners')
      .set({ last_seen_at: now })
      .where('id', '=', runner.id)
      .execute()
    const { taskId } = await seedRun(project, {
      kind: 'delivery',
      status: 'queued',
      started_by: owner.id,
      state: 'running',
    })
    const updated: string[] = []
    const stop = app.bus.subscribe((message) => {
      if (message.topic === 'task.updated') updated.push(message.taskId)
    })
    const settle = () => new Promise((resolve) => setTimeout(resolve, 200))
    const sweep = sweeper()

    later(90_000)
    await sweep.tick()
    await settle()
    expect(updated).toEqual([])

    later(1_000)
    await sweep.tick()
    await settle()
    stop()
    expect(updated).toEqual([taskId])
  })
})

describe('a hosted board’s sweeper', () => {
  it('does not sweep sightings, which a hosted board records none of (AC18)', async () => {
    const owner = await createUser('v@x.io')
    const project = await createProject('PAY', owner.id)
    const runner = await createRunner(owner.id)
    await db()
      .updateTable('runners')
      .set({ last_seen_at: now })
      .where('id', '=', runner.id)
      .execute()
    await seedRun(project, {
      kind: 'delivery',
      status: 'queued',
      started_by: owner.id,
      state: 'running',
      runner_id: runner.id,
    })
    const updated: string[] = []
    const stop = app.bus.subscribe((message) => {
      if (message.topic === 'task.updated') updated.push(message.taskId)
    })
    await new Sweeper(db(), () => now, MIN, quiet, { authMode: 'hosted' }).tick()
    await new Promise((resolve) => setTimeout(resolve, 200))
    stop()
    expect(updated).toEqual([])
  })
})
