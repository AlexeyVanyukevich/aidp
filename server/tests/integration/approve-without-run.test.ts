import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { GOOD_SPEC, seedProject, seedQueuedRun, seedTask } from './fixtures.js'

let app: FastifyInstance
let projectId: string
beforeAll(async () => {
  app = await buildTestApp()
})
beforeEach(async () => {
  await resetDb()
  projectId = (await seedProject(getTestDb())).id
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()
let counter = 0
async function draftSpec(): Promise<{ taskId: string; specId: string }> {
  counter += 1
  const { id } = await seedTask(db(), projectId, { state: 'backlog', number: counter + 100 })
  const response = await app.inject({
    method: 'POST',
    url: `/api/tasks/${id}/specs`,
    payload: { body_md: GOOD_SPEC },
  })
  return { taskId: id, specId: response.json().id }
}
const approve = (specId: string, payload?: unknown) =>
  app.inject({ method: 'POST', url: `/api/specs/${specId}/approve`, payload: payload as object })
const deliveryRuns = (taskId: string) =>
  db()
    .selectFrom('runs')
    .select(['id', 'status', 'spec_version', 'branch', 'pr_number'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .execute()
const stateOf = async (taskId: string) =>
  (
    await db()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
  ).state
const startRun = (taskId: string) =>
  app.inject({ method: 'POST', url: `/api/tasks/${taskId}/actions/start-run` })
const markDone = (taskId: string) =>
  app.inject({ method: 'PATCH', url: `/api/tasks/${taskId}`, payload: { state: 'done' } })

/** An idle Ready card: approved without a run. */
async function idleReady(note?: string) {
  const { taskId, specId } = await draftSpec()
  const response = await approve(specId, { queue_run: false, ...(note ? { note } : {}) })
  expect(response.statusCode).toBe(200)
  return { taskId, specId }
}

describe('approve body', () => {
  it.each([
    ['a non-boolean queue_run', { queue_run: 'no' }, 'queue_run'],
    ['an extra field', { queue_run: false, extra: 1 }, 'extra'],
  ])('refuses %s', async (_name, payload, field) => {
    const { taskId, specId } = await draftSpec()
    const response = await approve(specId, payload)
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'validation_error', details: { field } })
    expect(await stateOf(taskId)).toBe('spec_review')
    const spec = await db()
      .selectFrom('specs')
      .select('status')
      .where('id', '=', specId)
      .executeTakeFirstOrThrow()
    expect(spec.status).toBe('draft')
  })
})

describe('approving with queue_run', () => {
  it('false: approves, moves to Ready, stores the note, queues no run', async () => {
    const { taskId, specId } = await draftSpec()
    const response = await approve(specId, { queue_run: false, note: 'n' })
    expect(response.statusCode).toBe(200)
    expect(response.json().run_id).toBeNull()
    expect(response.json().spec).toMatchObject({ status: 'approved' })
    expect(await stateOf(taskId)).toBe('ready')
    const spec = await db()
      .selectFrom('specs')
      .select(['status', 'approval_note'])
      .where('id', '=', specId)
      .executeTakeFirstOrThrow()
    expect(spec).toEqual({ status: 'approved', approval_note: 'n' })
    expect(await deliveryRuns(taskId)).toEqual([])
  })

  it.each([
    ['no body', undefined],
    ['queue_run true', { queue_run: true }],
  ])('%s: queues one run and returns its id', async (_name, payload) => {
    const { taskId, specId } = await draftSpec()
    const response = await approve(specId, payload)
    expect(response.statusCode).toBe(200)
    const runs = await deliveryRuns(taskId)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'queued' })
    expect(response.json().run_id).toBe(runs[0]?.id)
  })
})

describe('Mark done on a Ready card', () => {
  it('cancels the queued runs with the move', async () => {
    const { taskId, runId } = await seedQueuedRun(db(), { projectId })
    const response = await markDone(taskId)
    expect(response.statusCode).toBe(200)
    expect(await stateOf(taskId)).toBe('done')
    const runs = await deliveryRuns(taskId)
    expect(runs.find((r) => r.id === runId)?.status).toBe('cancelled')
    expect(runs.filter((r) => r.status === 'queued')).toEqual([])
  })

  it('leaves an idle card with no run', async () => {
    const { taskId } = await idleReady()
    const response = await markDone(taskId)
    expect(response.statusCode).toBe(200)
    expect(await stateOf(taskId)).toBe('done')
    expect(await deliveryRuns(taskId)).toEqual([])
  })

  it('answers 409 and changes nothing when the queued run continues a pull request', async () => {
    const { taskId, runId } = await seedQueuedRun(db(), { projectId })
    await db()
      .updateTable('runs')
      .set({ branch: 'task/x', pr_number: 7 })
      .where('id', '=', runId)
      .execute()
    const response = await markDone(taskId)
    expect(response.statusCode).toBe(409)
    expect(await stateOf(taskId)).toBe('ready')
    expect((await deliveryRuns(taskId))[0]).toMatchObject({ id: runId, status: 'queued' })
  })
})

describe('start-run', () => {
  it('queues one run of the latest approved version and leaves the card in Ready', async () => {
    const { taskId, specId } = await idleReady()
    await db().updateTable('specs').set({ version: 2 }).where('id', '=', specId).execute()
    const response = await startRun(taskId)
    expect(response.statusCode).toBe(200)
    const runs = await deliveryRuns(taskId)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'queued', spec_version: 2 })
    expect(await stateOf(taskId)).toBe('ready')
  })

  it.each([
    ['a Ready card with a queued run', 'ready'],
    ['a Running card', 'running'],
    ['a Backlog card', 'backlog'],
  ] as const)('answers 409 for %s and queues nothing', async (_name, state) => {
    const { taskId } = await seedQueuedRun(db(), { projectId, state })
    const before = await deliveryRuns(taskId)
    const response = await startRun(taskId)
    expect(response.statusCode).toBe(409)
    expect(await deliveryRuns(taskId)).toEqual(before)
  })

  it('queues exactly one run when two requests arrive together', async () => {
    const { taskId } = await idleReady()
    const answers = await Promise.all([startRun(taskId), startRun(taskId)])
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 409])
    expect(await deliveryRuns(taskId)).toHaveLength(1)
  })

  it('refuses a second start once the first run is queued', async () => {
    const { taskId } = await idleReady()
    expect((await startRun(taskId)).statusCode).toBe(200)
    expect((await startRun(taskId)).statusCode).toBe(409)
    expect(await deliveryRuns(taskId)).toHaveLength(1)
  })

  it('gives the run the approval note when it is claimed', async () => {
    const { taskId } = await idleReady('n')
    await startRun(taskId)
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
    expect(claimed.json().work.run.spec.approval_note).toBe('n')
  })
})

describe('awaiting_start', () => {
  const read = async (taskId: string) =>
    (await app.inject({ method: 'GET', url: `/api/tasks/${taskId}` })).json().awaiting_start
  it('is true for an idle Ready card, false with a queued run and when Running', async () => {
    const idle = await idleReady()
    const queued = await seedQueuedRun(db(), { projectId, number: 50 })
    const running = await seedQueuedRun(db(), { projectId, number: 51, state: 'running' })
    expect(await read(idle.taskId)).toBe(true)
    expect(await read(queued.taskId)).toBe(false)
    expect(await read(running.taskId)).toBe(false)
  })
})
