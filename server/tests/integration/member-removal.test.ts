import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  addMember,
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
const SENTENCE = 'its starter was removed from the project'

/** A owns PAY and SHOP, B and C are members; B and A both have runs in flight. */
async function world() {
  const a = await createUser('a@x.io')
  const b = await createUser('b@x.io')
  const c = await createUser('c@x.io')
  const p = await createProject('PAY', a.id)
  const q = await createProject('SHOP', a.id)
  for (const id of [b.id, c.id]) await addMember(p, id)
  await addMember(q, b.id)
  await db().updateTable('projects').set({ run_limit: 10 }).execute()
  const runner = await createRunner(b.id)
  const by = { started_by: b.id, runner_id: runner.id }

  const queued = await seedRun(p, { kind: 'delivery', started_by: b.id, status: 'queued' })
  const running = await seedRun(p, {
    ...by,
    kind: 'delivery',
    status: 'running',
    state: 'running',
  })
  const gate = await seedRun(p, {
    ...by,
    kind: 'spec',
    status: 'paused',
    state: 'needs_approval',
  })
  const blocked = await seedRun(p, { ...by, kind: 'delivery', status: 'blocked', state: 'blocked' })
  const title = await seedRun(p, { ...by, kind: 'title', status: 'running', state: 'backlog' })
  const helpRun = await seedRun(p, {
    kind: 'help',
    started_by: b.id,
    status: 'running',
    taskId: blocked.taskId!,
  })
  const help = await seedHelp(helpRun.runId, {
    status: 'running',
    runner_id: runner.id,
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
  const others = await seedRun(p, {
    kind: 'delivery',
    started_by: a.id,
    status: 'running',
    state: 'running',
  })
  const elsewhere = await seedRun(q, { kind: 'delivery', started_by: b.id, status: 'queued' })
  const token = await app.inject({
    method: 'POST',
    url: `/api/runner/runs/${running.runId}/tokens`,
    headers: runner.auth,
  })
  return {
    a,
    b,
    c,
    runner,
    token: token.json().token as string,
    cookieA: await signIn(app, a.email),
    cookieC: await signIn(app, c.email),
    theirs: { queued, running, gate, blocked },
    side: { title, helpRun },
    helps: [help, question],
    approvalId,
    cleanup,
    others,
    elsewhere,
  }
}

const removeB = async (w: Awaited<ReturnType<typeof world>>) => {
  const response = await app.inject({
    method: 'DELETE',
    url: `/api/projects/PAY/members/${w.b.id}`,
    headers: { cookie: w.cookieA },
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

describe('removing a member (AC24)', () => {
  it('fails their unfinished runs and helps, and nobody else’s', async () => {
    const w = await world()
    await removeB(w)

    for (const { runId } of Object.values(w.theirs)) {
      expect(await run(runId)).toMatchObject({ status: 'failed', failure_reason: SENTENCE })
      expect(await causes(runId)).toEqual(['member_removed'])
    }
    for (const { runId } of Object.values(w.side)) {
      expect(await run(runId)).toMatchObject({ status: 'failed', failure_reason: SENTENCE })
      expect(await causes(runId)).toEqual([])
    }
    for (const id of w.helps)
      expect(
        await db().selectFrom('helps').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
      ).toMatchObject({ status: 'failed', reason: SENTENCE })
    expect((await run(w.others.runId)).status).toBe('running')
    expect((await run(w.elsewhere.runId)).status).toBe('queued')
  })

  it('closes their questions, tokens and cleanups, and places each card', async () => {
    const w = await world()
    await removeB(w)

    const approval = await db()
      .selectFrom('approval_requests')
      .select('status')
      .where('id', '=', w.approvalId)
      .executeTakeFirstOrThrow()
    expect(approval.status).toBe('withdrawn')
    const events = await app.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers: { authorization: `Bearer ${w.token}` },
      payload: { events: [] },
    })
    expect(events.statusCode).toBe(401)
    expect((await run(w.cleanup.runId)).pending).toBeNull()
    const cards = []
    for (const { taskId } of Object.values(w.theirs)) cards.push(await card(taskId))
    expect(cards).toEqual(['failed', 'failed', 'backlog', 'failed'])
    expect(await card(w.side.title.taskId)).toBe('backlog')
  })

  it('refuses the token of a help another member asked on their blocked run', async () => {
    const w = await world()
    await db()
      .updateTable('runs')
      .set({ started_by: w.a.id })
      .where('id', '=', w.side.helpRun.runId)
      .execute()
    const issued = await app.inject({
      method: 'POST',
      url: `/api/runner/helps/${w.helps[0]}/tokens`,
      headers: w.runner.auth,
    })
    const headers = { authorization: `Bearer ${issued.json().token}` }

    await removeB(w)

    const events = await app.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers,
      payload: { events: [] },
    })
    const mcp = await app.inject({ method: 'POST', url: '/mcp', headers, payload: {} })
    expect([events.statusCode, mcp.statusCode]).toEqual([401, 401])
  })

  it('leaves their runner nothing of that project, and the rest as before (AC25)', async () => {
    const w = await world()
    await removeB(w)
    const post = (url: string, payload: object) =>
      app.inject({ method: 'POST', url: `/api/runner/${url}`, headers: w.runner.auth, payload })

    const beat = await post('heartbeat', { runner_id: 'x', run_ids: [w.theirs.running.runId] })
    expect(beat.json()).toEqual({ cancel: [w.theirs.running.runId], pause: [] })
    const read = await app.inject({
      method: 'GET',
      url: `/api/runner/runs/${w.theirs.running.runId}`,
      headers: w.runner.auth,
    })
    expect(read.statusCode).toBe(404)
    const claim = await post('claim', { runner_id: 'x', wait_ms: 0 })
    expect(claim.json().work.run.id).toBe(w.elsewhere.runId)
    for (const lane of ['claim', 'helps/claim', 'ideas/claim'])
      expect(Object.values((await post(lane, { runner_id: 'x', wait_ms: 0 })).json())).toEqual([
        null,
      ])
  })
})

describe('the count asked before removing (AC27)', () => {
  it('answers the owner what the removal fails, and refuses a member', async () => {
    const a = await createUser('a@x.io')
    const b = await createUser('b@x.io')
    const c = await createUser('c@x.io')
    const p = await createProject('PAY', a.id)
    for (const id of [b.id, c.id]) await addMember(p, id)
    const ids = []
    for (const status of ['queued', 'queued', 'queued', 'succeeded'] as const)
      ids.push(
        (await seedRun(p, { kind: 'delivery', started_by: b.id, status, state: 'ready' })).runId,
      )
    const ask = async (cookie: string) =>
      app.inject({
        method: 'GET',
        url: `/api/projects/PAY/members/${b.id}/unfinished-runs`,
        headers: { cookie },
      })
    const cookie = await signIn(app, a.email)

    expect((await ask(cookie)).json()).toEqual({ unfinished_runs: 3 })
    expect((await ask(await signIn(app, c.email))).statusCode).toBe(403)

    await app.inject({
      method: 'DELETE',
      url: `/api/projects/PAY/members/${b.id}`,
      headers: { cookie },
    })
    const failed = await db()
      .selectFrom('runs')
      .select('id')
      .where('status', '=', 'failed')
      .execute()
    expect(failed.map((row) => row.id).sort()).toEqual(ids.slice(0, 3).sort())
  })
})
