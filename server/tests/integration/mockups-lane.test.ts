import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Sweeper } from '../../src/modules/runs/sweeper.js'
import { seedTask } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { addMockupRun, mockupsProject, seedMockup } from './mockups-world.js'

let app: FastifyInstance
beforeAll(async () => {
  app = await buildTestApp()
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})
const db = () => getTestDb()
const runner = { authorization: `Bearer ${TEST_RUNNER_KEY}` }
const lane = (path: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/runner/mockups/${path}`, headers: runner, payload })
const mainClaim = () =>
  app.inject({
    method: 'POST',
    url: '/api/runner/claim',
    headers: runner,
    payload: { runner_id: 'r1', wait_ms: 0 },
  })
const runRow = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

describe('the mockup lane (AC16)', () => {
  it('is never taken by the main claim; its own claim returns the mockup run, not an ideas run', async () => {
    const { project } = await mockupsProject()
    const mockup = await seedMockup(project.id, {
      kit: { kind: 'plain' },
      rounds: [{ status: 'queued', labels: [] }],
    })
    await db()
      .insertInto('runs')
      .values({
        task_id: null,
        project_id: project.id,
        kind: 'ideas',
        number: 1,
        status: 'queued',
        queued_at: new Date(),
      })
      .execute()
    expect((await mainClaim()).json().work).toBeNull()
    const claimed = (await lane('claim', { runner_id: 'r1', wait_ms: 0 })).json().mockup
    expect(claimed.run).toMatchObject({ id: mockup.rounds[0]?.runId, request: 'draw' })
    expect(claimed.project.key).toBe('ASK')
    expect(claimed.links).toEqual([])
    expect(claimed.draw).toMatchObject({
      mockup_number: 1,
      brief: 'A brief',
      kit: { kind: 'plain' },
      round: 1,
      base_variant_id: null,
    })
    expect((await lane('claim', { runner_id: 'r1', wait_ms: 0 })).json().mockup).toBeNull()
    const ideas = await db()
      .selectFrom('runs')
      .select('status')
      .where('kind', '=', 'ideas')
      .execute()
    expect(ideas).toEqual([{ status: 'queued' }])
  })

  it('names a kits run with its note and no draw', async () => {
    const { project } = await mockupsProject()
    await addMockupRun(project.id, { request: 'kits', note: 'forms' })
    const claimed = (await lane('claim', { runner_id: 'r1', wait_ms: 0 })).json().mockup
    expect(claimed.run).toMatchObject({ request: 'kits', note: 'forms' })
    expect(claimed.draw).toBeNull()
  })

  it('fails a run that stopped heartbeating once, with the runner was lost', async () => {
    const { project } = await mockupsProject()
    const runId = await addMockupRun(project.id, { status: 'running' })
    let now = new Date('2026-10-20T10:00:00Z')
    await db().updateTable('runs').set({ last_heartbeat_at: now }).execute()
    const sweep = new Sweeper(db(), () => now, 60_000, { warn: () => undefined })
    await sweep.tick()
    now = new Date(now.getTime() + 60_000 + 31_000)
    await sweep.tick()
    expect(await runRow(runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the runner was lost',
      queued_at: null,
    })
  })

  it('heartbeats, releases and reports ended runs', async () => {
    const { project } = await mockupsProject()
    const runId = await addMockupRun(project.id, { request: 'kits' })
    await lane('claim', { runner_id: 'r1', wait_ms: 0 })
    expect((await lane('heartbeat', { runner_id: 'r1', run_ids: [runId] })).json()).toEqual({
      stop: [],
    })
    expect((await lane('heartbeat', { runner_id: 'r2', run_ids: [runId] })).json().stop).toEqual([
      runId,
    ])
    expect((await lane(`${runId}/tokens`, {})).json().token).toEqual(expect.any(String))
    await lane(`${runId}/release`, { runner_id: 'r1' })
    expect(await runRow(runId)).toMatchObject({ status: 'queued', runner_id: null })
    await lane('claim', { runner_id: 'r1', wait_ms: 0 })
    await lane(`${runId}/fail`, { reason: 'the session saved nothing' })
    expect(await runRow(runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the session saved nothing',
    })
    expect((await lane('ended', { run_ids: [runId] })).json()).toEqual({ ended: [runId] })
  })

  it('ends an unsaved run as failed with the session saved nothing', async () => {
    const { project } = await mockupsProject()
    const runId = await addMockupRun(project.id, { request: 'kits' })
    await lane('claim', { runner_id: 'r1', wait_ms: 0 })
    const { token } = (await lane(`${runId}/tokens`, {})).json()
    const res = await app.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        events: [
          {
            id: crypto.randomUUID(),
            run_id: runId,
            phase_id: null,
            ts: new Date().toISOString(),
            type: 'run_end',
            agent: null,
            model: null,
            tool: null,
            target: null,
            status: 'suggested',
            duration_ms: null,
            usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
            payload: { outcome: 'suggested', reason: null },
          },
        ],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(await runRow(runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the session saved nothing',
    })
  })
})

describe('a project’s path is held while a mockup run is in flight (AC17)', () => {
  it('refuses a change of repo_path with run_in_flight', async () => {
    const { project } = await mockupsProject()
    await addMockupRun(project.id, { status: 'running' })
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/projects/ASK',
      payload: { repo_path: '/repos/elsewhere' },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().details.reason).toBe('run_in_flight')
  })
})

describe('the spec claim of a task filed from a mockup (AC24)', () => {
  it('carries the picked variant, and null for a task with none', async () => {
    const { project } = await mockupsProject()
    const mockup = await seedMockup(project.id, { kit: { kind: 'plain' } })
    const variantId = mockup.rounds[0]?.variantIds[1] ?? ''
    await db().updateTable('mockups').set({ picked_variant_id: variantId }).execute()
    const task = await seedTask(db(), project.id, { state: 'spec_draft' })
    await db()
      .updateTable('tasks')
      .set({ mockup_id: mockup.id })
      .where('id', '=', task.id)
      .execute()
    await db()
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: 'spec',
        number: 1,
        status: 'queued',
        queued_at: new Date(),
      })
      .execute()
    const work = (await mainClaim()).json().work
    expect(work.run.kind).toBe('spec')
    expect(work.run.mockup).toMatchObject({
      number: 1,
      kit: { kind: 'plain' },
      approximates: false,
      variant: { label: 'B', states: ['State'], kit_gaps: [] },
    })
    expect(work.run.mockup.variant.html).toContain('<h1>Page</h1>')
  })

  it('carries null for a spec run of a task with no mockup', async () => {
    const { project } = await mockupsProject()
    const task = await seedTask(db(), project.id, { state: 'spec_draft' })
    await db()
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: 'spec',
        number: 1,
        status: 'queued',
        queued_at: new Date(),
      })
      .execute()
    expect((await mainClaim()).json().work.run.mockup).toBeNull()
  })
})
