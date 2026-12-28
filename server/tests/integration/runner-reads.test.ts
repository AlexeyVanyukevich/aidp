import { join } from 'node:path'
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
  signIn,
  TEST_RUNNER_KEY,
  testConfig,
} from './helpers.js'
import { seedTask } from './fixtures.js'

const SERVER_HOME = testConfig().home
const SECRETS_KEY = Buffer.alloc(32, 7)

let app: FastifyInstance
let local: FastifyInstance

beforeAll(async () => {
  app = await buildTestApp({ config: { authMode: 'hosted', secretsKey: SECRETS_KEY } })
  local = await buildTestApp()
})
beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await app.close()
  await local.close()
  await closeTestDb()
})

const db = () => getTestDb()
const ZERO = '00000000-0000-4000-8000-000000000000'

/** Projects the server's machine has paths for, with a link and a saved token, owned by A. */
async function world() {
  const a = await createUser('a@x.io')
  const p = await createProject('PAY', a.id, join(SERVER_HOME, 'repos', 'PAY'))
  const q = await createProject('SHOP', a.id, join(SERVER_HOME, 'repos', 'SHOP'))
  await db()
    .updateTable('projects')
    .set({ run_limit: 5, github_token_enc: 'saved-token-ciphertext' })
    .execute()
  // The server's machine has a row for both, which a hosted claim still never names.
  await db()
    .insertInto('project_links')
    .values({ project_id: p, linked_project_id: q, note: 'shared' })
    .execute()
  return { a, p, q }
}

let numbers = 0

async function delivery(
  projectId: string,
  startedBy: string,
  values: {
    taskId?: string
    state?: 'ready' | 'running' | 'review'
    number?: number
    status?: 'queued' | 'running' | 'succeeded' | 'cancelled'
    runner_id?: string
    pending?: 'resume' | 'cleanup'
    continues_run?: number
  } = {},
) {
  const { taskId: known, state = 'ready', status = 'queued', number = 1, ...rest } = values
  const taskId = known ?? (await seedTask(db(), projectId, { state, number: ++numbers })).id
  if (known === undefined)
    await db()
      .insertInto('specs')
      .values({ task_id: taskId, version: 1, body_md: 'b', status: 'approved', criteria: null })
      .execute()
  const run = await db()
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'delivery',
      number,
      spec_version: 1,
      status,
      queued_at: status === 'queued' || values.pending !== undefined ? new Date() : null,
      started_by: startedBy,
      ...rest,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { taskId, runId: run.id }
}

const event = (runId: string, ts: string) =>
  db()
    .insertInto('events')
    .values({
      id: crypto.randomUUID(),
      run_id: runId,
      phase_id: null,
      ts,
      type: 'message',
      agent: null,
      model: null,
      tool: null,
      target: null,
      status: null,
      duration_ms: null,
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      cache_write_5m: 0,
      payload: JSON.stringify({ text: ts }),
    })
    .execute()

type Headers = Record<string, string>
const get = (server: FastifyInstance, url: string, headers: Headers) =>
  server.inject({ method: 'GET', url, headers })

describe('a runner’s run reads (AC12)', () => {
  /** L holds a send-back of an earlier run; M is another runner of the same owner. */
  async function sentBack() {
    const w = await world()
    const l = await createRunner(w.a.id, { name: 'L' })
    const m = await createRunner(w.a.id, { name: 'M' })
    const first = await delivery(w.p, w.a.id, { state: 'review', status: 'succeeded' })
    const second = await delivery(w.p, w.a.id, {
      taskId: first.taskId,
      number: 2,
      status: 'running',
      runner_id: l.id,
      continues_run: 1,
    })
    await event(first.runId, '2026-10-11T10:00:00.000Z')
    await event(second.runId, '2026-10-11T11:00:00.000Z')
    const cookie = await signIn(app, w.a.email)
    return { ...w, l, m, cookie, runs: [second.runId, first.runId] }
  }

  it('answers the holder what a member’s session reads, the earlier run included', async () => {
    const s = await sentBack()
    for (const runId of s.runs)
      for (const path of [runId, `${runId}/events?limit=1000`]) {
        const session = await get(app, `/api/runs/${path}`, { cookie: s.cookie })
        const runner = await get(app, `/api/runner/runs/${path}`, s.l.auth)
        expect(session.statusCode).toBe(200)
        expect(runner.statusCode).toBe(200)
        expect(runner.json()).toEqual(session.json())
      }
  })

  it('answers another runner, and an owner who left, 404', async () => {
    const s = await sentBack()
    const status = async (headers: Headers) => {
      const answers = []
      for (const runId of s.runs)
        for (const path of [runId, `${runId}/events`])
          answers.push((await get(app, `/api/runner/runs/${path}`, headers)).statusCode)
      return answers
    }
    expect(await status(s.m.auth)).toEqual([404, 404, 404, 404])
    await db().deleteFrom('project_members').where('user_id', '=', s.a.id).execute()
    expect(await status(s.l.auth)).toEqual([404, 404, 404, 404])
  })

  it('keeps the session’s routes closed to a runner key', async () => {
    const s = await sentBack()
    expect((await get(app, `/api/runs/${s.runs[0]}`, s.l.auth)).statusCode).toBe(401)
  })

  it('lets the shared key of a local board read any run', async () => {
    const w = await world()
    const { runId } = await delivery(w.p, w.a.id)
    const read = (key: string) =>
      get(local, `/api/runner/runs/${runId}`, { authorization: `Bearer ${key}` })
    expect((await read(TEST_RUNNER_KEY)).json()).toMatchObject({ id: runId })
    expect((await read('x'.repeat(40))).statusCode).toBe(401)
  })
})

describe('a hosted claim’s answers (AC14)', () => {
  it('name no path of the server’s machine and hold none of its secrets', async () => {
    const w = await world()
    const runner = await createRunner(w.a.id)
    const post = async (url: string) => {
      const response = await app.inject({
        method: 'POST',
        url: `/api/runner/${url}`,
        headers: runner.auth,
        payload: { runner_id: 'x', wait_ms: 0 },
      })
      expect(response.statusCode).toBe(200)
      return response
    }

    const bodies = []
    await delivery(w.p, w.a.id)
    bodies.push(await post('claim'))
    await delivery(w.p, w.a.id, { state: 'running', pending: 'resume', runner_id: runner.id })
    bodies.push(await post('claim'))
    await delivery(w.p, w.a.id, {
      state: 'review',
      status: 'cancelled',
      pending: 'cleanup',
      runner_id: runner.id,
    })
    bodies.push(await post('claim'))
    const helpRun = await db()
      .insertInto('runs')
      .values({
        task_id: (await seedTask(db(), w.p, { state: 'ready', number: ++numbers })).id,
        kind: 'help',
        number: 1,
        status: 'queued',
        queued_at: null,
        started_by: w.a.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db()
      .insertInto('helps')
      .values({
        run_id: helpRun.id,
        approval_id: null,
        decision: 'proposal',
        subject: JSON.stringify({ proposal_id: ZERO }),
        question_index: null,
        mode: 'advise',
        status: 'queued',
        result: null,
        reason: null,
        phase_id: null,
        runner_id: null,
        started_at: null,
        ended_at: null,
        last_heartbeat_at: null,
      })
      .execute()
    bodies.push(await post('helps/claim'))
    await db()
      .insertInto('runs')
      .values({
        task_id: null,
        project_id: w.p,
        kind: 'ideas',
        number: 1,
        status: 'queued',
        queued_at: null,
        started_by: w.a.id,
      })
      .execute()
    bodies.push(await post('ideas/claim'))
    await db()
      .insertInto('runs')
      .values({
        task_id: null,
        project_id: w.p,
        kind: 'mockup',
        mockup_request: 'kits',
        number: 1,
        status: 'queued',
        queued_at: new Date(),
        started_by: w.a.id,
      })
      .execute()
    bodies.push(await post('mockups/claim'))

    const [start, resume, cleanup, help, ideas, mockups] = bodies.map((response) => response.json())
    expect(start.work.kind).toBe('start')
    expect(resume.work.kind).toBe('resume')
    expect(cleanup.work.kind).toBe('cleanup')
    const paths = [
      start.work.run.project,
      ...start.work.run.links,
      resume.work.run.project,
      ...resume.work.run.links,
      cleanup.work.run,
      help.help.decision_work,
      ...help.help.decision_work.links,
      ideas.ideas.project,
      ...ideas.ideas.links,
      mockups.mockup.project,
      ...mockups.mockup.links,
    ].map((source) => source.repo_path)
    expect(paths).toEqual(Array(11).fill(null))
    for (const { body } of bodies)
      for (const secret of [
        JSON.stringify(SERVER_HOME).slice(1, -1),
        'saved-token-ciphertext',
        SECRETS_KEY.toString('base64'),
        TEST_RUNNER_KEY,
      ])
        expect(body).not.toContain(secret)
  })
})
