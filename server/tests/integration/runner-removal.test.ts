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
  seedApproval,
  seedHelp,
  seedRun,
  signIn,
} from './helpers.js'

let app: FastifyInstance

beforeAll(async () => {
  app = await buildTestApp({ config: { authMode: 'hosted' } })
})
beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()
const SENTENCE = 'its runner was removed'

/** A's runner L in the middle of every kind of work, and D, A's idle runner. */
async function world() {
  const a = await createUser('a@x.io')
  const p = await createProject('PAY', a.id)
  await db().updateTable('projects').set({ run_limit: 10 }).execute()
  const l = await createRunner(a.id, { name: 'L' })
  const d = await createRunner(a.id, { name: 'D' })
  const by = { started_by: a.id, runner_id: l.id }

  const spec = await seedRun(p, { ...by, kind: 'spec', status: 'running', state: 'spec_draft' })
  const gate = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'paused',
    state: 'needs_approval',
  })
  const blocked = await seedRun(p, { ...by, kind: 'delivery', status: 'blocked', state: 'blocked' })
  const resuming = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'queued',
    pending: 'resume',
    state: 'running',
  })
  const earlier = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'succeeded',
    state: 'running',
  })
  const continuing = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'running',
    taskId: earlier.taskId!,
    number: 2,
    continues_run: 1,
  })
  const cancelling = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'running',
    state: 'failed',
    cancel_requested: true,
  })
  const title = await seedRun(p, { ...by, kind: 'title', status: 'running', state: 'backlog' })
  const ideas = await seedRun(p, { ...by, kind: 'ideas', status: 'running' })
  const helpRun = await seedRun(p, {
    kind: 'help',
    started_by: a.id,
    status: 'running',
    taskId: blocked.taskId!,
  })
  const help = await seedHelp(helpRun.runId, {
    status: 'running',
    runner_id: l.id,
    subject: { run_id: blocked.runId, task_state: 'blocked' },
  })
  const approvalId = await seedApproval(gate.runId)
  const question = await seedHelp(gate.runId, { status: 'queued', approvalId })
  const cleanup = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'cancelled',
    pending: 'cleanup',
    state: 'failed',
  })
  const fresh = await seedRun(p, { kind: 'delivery', started_by: a.id, status: 'queued' })
  return {
    a,
    l,
    d,
    cookie: await signIn(app, a.email),
    held: { spec, gate, blocked, resuming, continuing, cancelling },
    side: { title, ideas, helpRun },
    helps: [help, question],
    approvalId,
    cleanup,
    fresh,
  }
}

const remove = async (cookie: string, runnerId: string) => {
  const response = await app.inject({
    method: 'DELETE',
    url: `/api/runners/${runnerId}`,
    headers: { cookie },
  })
  expect(response.statusCode).toBe(204)
}

const run = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
const card = async (taskId: string | null) =>
  (
    await db()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId!)
      .executeTakeFirstOrThrow()
  ).state
const causes = async (runId: string) =>
  (await db().selectFrom('run_failures').select('cause').where('run_id', '=', runId).execute()).map(
    (row) => row.cause,
  )

describe('removing a runner (AC22)', () => {
  it('is counted as every run it would end', async () => {
    const w = await world()
    const list = await app.inject({
      method: 'GET',
      url: '/api/runners',
      headers: { cookie: w.cookie },
    })
    const counts = list
      .json()
      .map((r: { name: string; unfinished_runs: number }) => [r.name, r.unfinished_runs])
    expect(counts).toEqual([
      ['L', 9],
      ['D', 0],
    ])
  })

  it('fails every unfinished run it holds and the helps on them', async () => {
    const w = await world()
    await remove(w.cookie, w.l.id)

    for (const { runId } of Object.values(w.held)) {
      expect(await run(runId)).toMatchObject({
        status: 'failed',
        failure_reason: SENTENCE,
        pending: null,
        queued_at: null,
      })
      expect(await causes(runId)).toEqual(['runner_removed'])
    }
    for (const { runId } of Object.values(w.side)) {
      expect(await run(runId)).toMatchObject({ status: 'failed', failure_reason: SENTENCE })
      expect(await causes(runId)).toEqual([])
    }
    for (const id of w.helps)
      expect(
        await db().selectFrom('helps').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
      ).toMatchObject({ status: 'failed', reason: SENTENCE })
    const approval = await db()
      .selectFrom('approval_requests')
      .select('status')
      .where('id', '=', w.approvalId)
      .executeTakeFirstOrThrow()
    expect(approval.status).toBe('withdrawn')
  })

  it('places each card where Cancel would, and queues no cleanup', async () => {
    const w = await world()
    await remove(w.cookie, w.l.id)

    const cards = []
    for (const { taskId } of Object.values(w.held)) cards.push(await card(taskId))
    // The spec run's draft is dropped; the card a Cancel had moved stays where it put it.
    expect(cards).toEqual(['backlog', 'failed', 'failed', 'failed', 'review', 'failed'])
    expect(await card(w.side.title.taskId)).toBe('backlog')
    const pending = await db()
      .selectFrom('runs')
      .select('id')
      .where('pending', '=', 'cleanup')
      .execute()
    expect(pending).toEqual([])
  })

  it('leaves work that never started to the owner’s other runners', async () => {
    const w = await world()
    await remove(w.cookie, w.l.id)

    expect((await run(w.fresh.runId)).status).toBe('queued')
    const claim = await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: w.d.auth,
      payload: { runner_id: 'x', wait_ms: 0 },
    })
    expect(claim.json().work.run.id).toBe(w.fresh.runId)
  })
})

describe('a removed runner’s tokens (AC23)', () => {
  it('are refused on events and on /mcp', async () => {
    const w = await world()
    const issued = await app.inject({
      method: 'POST',
      url: `/api/runner/runs/${w.held.spec.runId}/tokens`,
      headers: w.l.auth,
    })
    const headers = { authorization: `Bearer ${issued.json().token}` }
    await remove(w.cookie, w.l.id)

    const events = await app.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers,
      payload: { events: [] },
    })
    const mcp = await app.inject({ method: 'POST', url: '/mcp', headers, payload: {} })
    expect([events.statusCode, mcp.statusCode]).toEqual([401, 401])
  })
})
