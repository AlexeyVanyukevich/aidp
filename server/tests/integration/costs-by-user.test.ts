import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { CostService } from '../../src/modules/costs/cost.service.js'
import { seedQueuedRun } from './fixtures.js'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'

beforeEach(resetDb)
afterAll(closeTestDb)
const db = () => getTestDb()

async function addRun(taskId: string, number: number, startedBy: string | null, output: number) {
  const run = await db()
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'delivery',
      number,
      spec_version: 1,
      status: 'succeeded',
      started_by: startedBy,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db()
    .insertInto('events')
    .values({
      id: crypto.randomUUID(),
      run_id: run.id,
      phase_id: null,
      ts: new Date('2026-12-01T10:00:00Z'),
      type: 'message',
      agent: 'builder',
      model: 'm',
      tool: null,
      target: null,
      status: null,
      duration_ms: null,
      input: 0,
      output,
      cache_read: 0,
      cache_write: 0,
      payload: '{}',
    })
    .execute()
}

describe('GET /api/projects/:key/costs/by-user (AC18)', () => {
  it('sums per starter, with one entry for runs no user started', async () => {
    const a = await createUser('a@example.com')
    const b = await createUser('b@example.com')
    const outsider = await createUser('c@example.com')
    const seeded = await seedQueuedRun(db(), { projectKey: 'PAY' })
    await addMember(seeded.projectId, a.id)
    await addMember(seeded.projectId, b.id)
    await db()
      .insertInto('prices')
      .values({
        model: 'm',
        effective_from: '2026-01-01',
        input: 1,
        output: 1,
        cache_read: 0,
        cache_write: 0,
        cache_write_5m: 0,
      })
      .execute()
    await addRun(seeded.taskId, 2, a.id, 1_000_000)
    await addRun(seeded.taskId, 3, a.id, 2_000_000)
    await addRun(seeded.taskId, 4, b.id, 4_000_000)
    await addRun(seeded.taskId, 5, null, 8_000_000)

    const app = await buildTestApp({ config: { authMode: 'hosted' } })
    const cookie = await signIn(app, a.email)
    const response = await app.inject({
      method: 'GET',
      url: '/api/projects/PAY/costs/by-user',
      headers: { cookie },
    })
    expect(response.statusCode).toBe(200)
    const entries = response.json() as {
      user: { id: string; email: string } | null
      usd: number
      complete: boolean
      runs: number
    }[]
    expect(entries).toHaveLength(3)
    const of = (id: string | null) => entries.find((e) => (e.user?.id ?? null) === id)
    expect(of(a.id)).toMatchObject({ user: { email: a.email }, usd: 3, runs: 2, complete: true })
    expect(of(b.id)).toMatchObject({ usd: 4, runs: 1 })
    expect(of(null)).toMatchObject({ user: null, usd: 8, runs: 2 })
    const total = (await new CostService(db()).totals([seeded.taskId])).get(seeded.taskId)
    expect(entries.reduce((sum, e) => sum + e.usd, 0)).toBeCloseTo(total?.usd ?? -1)

    const other = await signIn(app, outsider.email)
    const hidden = await app.inject({
      method: 'GET',
      url: '/api/projects/PAY/costs/by-user',
      headers: { cookie: other },
    })
    expect(hidden.statusCode).toBe(404)
    await app.close()
  })
})

describe('five-minute cache writes (AC8)', () => {
  it('are priced at their own rate by the Cost tab, the task totals and the by-user totals', async () => {
    const user = await createUser('a@example.com')
    const seeded = await seedQueuedRun(db(), { projectKey: 'PAY' })
    await db()
      .insertInto('prices')
      .values({
        model: 'm',
        effective_from: '2026-01-01',
        input: 1,
        output: 1,
        cache_read: 0,
        cache_write: 10,
        cache_write_5m: 6,
      })
      .execute()
    const run = await db()
      .insertInto('runs')
      .values({
        task_id: seeded.taskId,
        kind: 'delivery',
        number: 2,
        spec_version: 1,
        status: 'succeeded',
        started_by: user.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db()
      .insertInto('events')
      .values({
        id: crypto.randomUUID(),
        run_id: run.id,
        phase_id: null,
        ts: new Date('2026-12-01T10:00:00Z'),
        type: 'message',
        agent: 'verifier',
        model: 'm',
        tool: null,
        target: null,
        status: null,
        duration_ms: null,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 1_000_000,
        cache_write_5m: 250_000,
        payload: '{}',
      })
      .execute()
    const costs = new CostService(db())
    const tab = await costs.forTask(seeded.taskId)
    const total = (await costs.totals([seeded.taskId])).get(seeded.taskId)
    const byUser = (await costs.byUser(seeded.projectId)).find((e) => e.user?.id === user.id)
    // 0.25 x 6 + 0.75 x 10
    expect(tab.totals.usd).toBeCloseTo(9, 10)
    expect(total?.usd).toBeCloseTo(9, 10)
    expect(byUser?.usd).toBeCloseTo(9, 10)
  })
})
