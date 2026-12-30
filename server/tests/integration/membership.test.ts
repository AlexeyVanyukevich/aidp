import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { seedProject, seedQueuedRun } from './fixtures.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const hosted = { config: { authMode: 'hosted' as const } }

interface Ids {
  key: string
  taskId: string
  runId: string
  specId: string
  approvalId: string
  proposalId: string
}

/**
 * A project of one owner with a task, an approved spec, a queued run, an open approval and an
 * unsettled proposal.
 */
async function world(key: string, ownerId: string): Promise<Ids> {
  const db = getTestDb()
  const seeded = await seedQueuedRun(db, { projectKey: key })
  await addMember(seeded.projectId, ownerId)
  await db
    .updateTable('project_members')
    .set({ role: 'owner' })
    .where('project_id', '=', seeded.projectId)
    .execute()
  const spec = await db
    .selectFrom('specs')
    .select('id')
    .where('task_id', '=', seeded.taskId)
    .executeTakeFirstOrThrow()
  const approval = await db
    .insertInto('approval_requests')
    .values({
      run_id: seeded.runId,
      kind: 'question',
      question: 'Which one?',
      options: JSON.stringify([]),
      status: 'open',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const phaseId = crypto.randomUUID()
  await db
    .insertInto('phases')
    .values({
      id: phaseId,
      run_id: seeded.runId,
      name: 'build',
      attempt: 1,
      agent: 'builder',
      model: 'sonnet',
      status: 'running',
      session_id: null,
      summary_md: null,
      reported_cost: null,
      started_at: new Date(),
      ended_at: null,
    })
    .execute()
  const proposal = await db
    .insertInto('proposals')
    .values({
      run_id: seeded.runId,
      phase_id: phaseId,
      task_id: seeded.taskId,
      project_id: seeded.projectId,
      number: 1,
      title: 'A finding',
      description_md: 'd',
      related: false,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return {
    key,
    taskId: seeded.taskId,
    runId: seeded.runId,
    specId: spec.id,
    approvalId: approval.id,
    proposalId: proposal.id,
  }
}

interface Row {
  name: string
  method: 'GET' | 'POST' | 'PATCH'
  url: (ids: Ids) => string
  /** Which part of the url names the record: swapped for a missing one to get its answer. */
  swap: (ids: Ids) => string
  payload?: unknown
}

const ZERO = '00000000-0000-4000-8000-000000000000'
const task = (ids: Ids) => ids.taskId
const run = (ids: Ids) => ids.runId
const spec = (ids: Ids) => ids.specId
const approval = (ids: Ids) => ids.approvalId
const key = (ids: Ids) => ids.key

const ROWS: Row[] = [
  { name: 'project tasks', method: 'GET', url: (i) => `/api/projects/${i.key}/tasks`, swap: key },
  { name: 'a task', method: 'GET', url: (i) => `/api/tasks/${i.taskId}`, swap: task },
  { name: 'its runs', method: 'GET', url: (i) => `/api/tasks/${i.taskId}/runs`, swap: task },
  { name: 'a run', method: 'GET', url: (i) => `/api/runs/${i.runId}`, swap: run },
  { name: 'its events', method: 'GET', url: (i) => `/api/runs/${i.runId}/events`, swap: run },
  { name: 'its files', method: 'GET', url: (i) => `/api/runs/${i.runId}/files`, swap: run },
  { name: 'its costs', method: 'GET', url: (i) => `/api/tasks/${i.taskId}/costs`, swap: task },
  { name: 'approvals', method: 'GET', url: (i) => `/api/tasks/${i.taskId}/approvals`, swap: task },
  { name: 'helps', method: 'GET', url: (i) => `/api/tasks/${i.taskId}/helps`, swap: task },
  { name: 'proposals', method: 'GET', url: (i) => `/api/tasks/${i.taskId}/proposals`, swap: task },
  { name: 'specs', method: 'GET', url: (i) => `/api/tasks/${i.taskId}/specs`, swap: task },
  {
    name: 'a task action',
    method: 'POST',
    url: (i) => `/api/tasks/${i.taskId}/actions/cancel`,
    swap: task,
  },
  {
    name: 'an approval answer',
    method: 'POST',
    url: (i) => `/api/approvals/${i.approvalId}/answer`,
    swap: approval,
    payload: { text: 'x' },
  },
  {
    name: 'a spec approve',
    method: 'POST',
    url: (i) => `/api/specs/${i.specId}/approve`,
    swap: spec,
    payload: {},
  },
  {
    name: 'a project patch',
    method: 'PATCH',
    url: (i) => `/api/projects/${i.key}`,
    swap: key,
    payload: { setup_command: 'npm ci' },
  },
  {
    name: 'its test commands',
    method: 'GET',
    url: (i) => `/api/projects/${i.key}/test-commands`,
    swap: key,
  },
  {
    name: 'a settled proposal',
    method: 'POST',
    url: (i) => `/api/tasks/${i.taskId}/proposals/${i.proposalId}/settle`,
    swap: task,
    payload: { variant: 'file' },
  },
]

async function send(app: FastifyInstance, cookie: string, row: Row, url: string) {
  return app.inject({
    method: row.method,
    url,
    headers: { cookie },
    ...(row.payload === undefined ? {} : { payload: row.payload as object }),
  })
}

describe('scoping by membership (AC11)', () => {
  it.each(ROWS)('$name: a stranger gets what a missing record gets', async (row) => {
    const app = await buildTestApp(hosted)
    const owner = await createUser('owner@x.io')
    const stranger = await createUser('stranger@x.io')
    const ids = await world('PAY', owner.id)
    const cookieOwner = await signIn(app, owner.email)
    const cookieStranger = await signIn(app, stranger.email)

    const url = row.url(ids)
    const swapped = url.replace(row.swap(ids), row.swap(ids) === ids.key ? 'ZZZ' : ZERO)
    const hidden = await send(app, cookieStranger, row, url)
    const missing = await send(app, cookieOwner, row, swapped)
    expect(hidden.statusCode).toBe(404)
    expect(missing.statusCode).toBe(404)
    // The key names itself in its message; compare with the key the stranger asked about.
    const expected =
      row.swap(ids) === ids.key
        ? missing.json().message.replace('ZZZ', ids.key)
        : missing.json().message
    expect(hidden.json()).toEqual({ error: 'not_found', message: expected })

    const own = await send(app, cookieOwner, row, url)
    expect(own.statusCode).not.toBe(401)
    expect(own.statusCode).not.toBe(404)
    await app.close()
  })
})

describe('lists (AC12)', () => {
  it('shows each user only their own project and approval', async () => {
    const app = await buildTestApp(hosted)
    const a = await createUser('a@x.io')
    const b = await createUser('b@x.io')
    await world('AAA', a.id)
    await world('BBB', b.id)
    for (const [user, mine] of [
      [a, 'AAA'],
      [b, 'BBB'],
    ] as const) {
      const cookie = await signIn(app, user.email)
      const projects = await app.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { cookie },
      })
      expect(projects.json().map((p: { key: string }) => p.key)).toEqual([mine])
      const approvals = await app.inject({
        method: 'GET',
        url: '/api/approvals?status=open',
        headers: { cookie },
      })
      expect(approvals.json().map((x: { project_key: string }) => x.project_key)).toEqual([mine])
    }
    await app.close()
  })
})

describe('links (AC14)', () => {
  it('needs membership of both projects, and hides a project it may not see', async () => {
    const app = await buildTestApp(hosted)
    const a = await createUser('a@x.io')
    const b = await createUser('b@x.io')
    const db = getTestDb()
    const p = await seedProject(db, { key: 'PPP' })
    const q = await seedProject(db, { key: 'QQQ' })
    const r = await seedProject(db, { key: 'RRR' })
    await addMember(p.id, a.id)
    await addMember(q.id, a.id)
    await addMember(r.id, b.id)
    const cookie = await signIn(app, a.email)
    const add = (target: string) =>
      app.inject({
        method: 'POST',
        url: '/api/projects/PPP/links',
        headers: { cookie },
        payload: { target, note: 'n' },
      })
    const toQ = await add('QQQ')
    const toR = await add('RRR')
    const toNone = await add('NOPE')
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/projects/PPP/links/RRR',
      headers: { cookie },
    })
    expect([toQ.statusCode, toR.statusCode, toNone.statusCode, del.statusCode]).toEqual([
      201, 404, 404, 404,
    ])
    expect(toR.json().message).toBe('No project RRR')
    expect(toNone.json().message).toBe('No project NOPE')
    const links = await db.selectFrom('project_links').select('linked_project_id').execute()
    expect(links.map((l) => l.linked_project_id)).toEqual([q.id])
    await app.close()
  })

  it('still links any project in local mode', async () => {
    const app = await buildTestApp()
    const db = getTestDb()
    await seedProject(db, { key: 'PPP' })
    await seedProject(db, { key: 'RRR' })
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects/PPP/links',
      payload: { target: 'RRR', note: 'n' },
    })
    expect(response.statusCode).toBe(201)
    await app.close()
  })
})

describe('members (AC15)', () => {
  it('lets only the owner add and remove, and a removed member loses the project', async () => {
    const app = await buildTestApp(hosted)
    const owner = await createUser('owner@x.io')
    const member = await createUser('member@x.io')
    const stranger = await createUser('stranger@x.io')
    const p = await seedProject(getTestDb(), { key: 'PAY' })
    await getTestDb()
      .insertInto('project_members')
      .values({ project_id: p.id, user_id: owner.id, role: 'owner' })
      .execute()
    await addMember(p.id, member.id)
    const cookieOwner = await signIn(app, owner.email)
    const cookieMember = await signIn(app, member.email)
    const cookieStranger = await signIn(app, stranger.email)
    const post = (cookie: string, email: string) =>
      app.inject({
        method: 'POST',
        url: '/api/projects/PAY/members',
        headers: { cookie },
        payload: { email },
      })
    const results = [
      await post(cookieOwner, stranger.email),
      await post(cookieOwner, 'unknown@x.io'),
      await post(cookieOwner, stranger.email),
      await post(cookieMember, stranger.email),
      await app.inject({
        method: 'DELETE',
        url: `/api/projects/PAY/members/${stranger.id}`,
        headers: { cookie: cookieOwner },
      }),
      await app.inject({
        method: 'DELETE',
        url: `/api/projects/PAY/members/${owner.id}`,
        headers: { cookie: cookieOwner },
      }),
    ]
    expect(results.map((r) => r.statusCode)).toEqual([201, 404, 409, 403, 204, 400])
    expect(results[3]!.json().error).toBe('forbidden')
    expect(results[5]!.json().error).toBe('validation_error')
    const after = await app.inject({
      method: 'GET',
      url: '/api/projects/PAY/tasks',
      headers: { cookie: cookieStranger },
    })
    expect(after.statusCode).toBe(404)
    const list = await app.inject({
      method: 'GET',
      url: '/api/projects/PAY/members',
      headers: { cookie: cookieMember },
    })
    expect(
      list
        .json()
        .map((m: { email: string }) => m.email)
        .sort(),
    ).toEqual(['member@x.io', 'owner@x.io'])
    await app.close()
  })
})

describe('spec lessons of a hosted project (AC5)', () => {
  it('refuses a non-member who adds, edits or removes one', async () => {
    const app = await buildTestApp(hosted)
    const owner = await createUser('owner@x.io')
    const stranger = await createUser('stranger@x.io')
    await world('PAY', owner.id)
    const cookieOwner = await signIn(app, owner.email)
    const cookieStranger = await signIn(app, stranger.email)
    const url = '/api/projects/PAY/lessons'

    const added = await app.inject({
      method: 'POST',
      url,
      headers: { cookie: cookieOwner },
      payload: { text: 'Kept.' },
    })
    expect(added.statusCode).toBe(201)
    const one = `${url}/${added.json().id}`
    for (const request of [
      { method: 'POST' as const, url, payload: { text: 'Sneaked.' } },
      { method: 'PATCH' as const, url: one, payload: { text: 'Changed.' } },
      { method: 'DELETE' as const, url: one },
    ]) {
      const refused = await app.inject({ ...request, headers: { cookie: cookieStranger } })
      expect(refused.statusCode).toBe(404)
    }
    const list = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: cookieOwner },
    })
    expect(list.json()[0].lessons).toEqual([added.json()])
    await app.close()
  })
})
