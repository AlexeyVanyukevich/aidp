import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { publish, type BoardMessage } from '../../src/shared/bus.js'
import { Sweeper } from '../../src/modules/runs/sweeper.js'
import { hashToken } from '../../src/shared/tokens.js'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { seedIdea, ideasWorld, addIdeasRun, IMPROVEMENT_DESCRIPTION } from './ideas-world.js'
import { seedProject, seedQueuedRun } from './fixtures.js'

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
const request = (body: unknown, key = 'ASK') =>
  app.inject({ method: 'POST', url: `/api/projects/${key}/ideas`, payload: body as object })
const runner_ = (path: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/runner/ideas/${path}`, headers: runner, payload })
const runRow = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

function observe(): { messages: BoardMessage[]; stop: () => void } {
  const messages: BoardMessage[] = []
  const stop = app.bus.subscribe((message) => messages.push(message))
  return { messages, stop }
}
const settleBus = () => new Promise((done) => setTimeout(done, 150))
const ideasUpdated = (messages: BoardMessage[]) =>
  messages.filter((m) => m.topic === 'ideas.updated')

describe('POST /api/projects/:key/ideas (AC4)', () => {
  const rows: { name: string; body: object; status: number; note?: string | null }[] = [
    { name: 'a note is trimmed', body: { note: '  speed  ' }, status: 201, note: 'speed' },
    { name: 'no note is null', body: {}, status: 201, note: null },
    { name: 'a blank note is null', body: { note: '   ' }, status: 201, note: null },
    { name: 'a note of 1,000 characters', body: { note: 'x'.repeat(1000) }, status: 201 },
    { name: 'a note of 1,001 characters', body: { note: 'x'.repeat(1001) }, status: 400 },
    { name: 'an extra field', body: { note: 'a', more: 1 }, status: 400 },
  ]
  it.each(rows)('$name', async (row) => {
    const w = await ideasWorld({ status: 'succeeded', number: 0 })
    await db().deleteFrom('runs').where('id', '=', w.runId).execute()
    const response = await request(row.body)
    expect(response.statusCode).toBe(row.status)
    if (row.status === 201) {
      const view = response.json()
      expect(view).toMatchObject({ number: 1, status: 'queued' })
      if (row.note !== undefined) expect(view.note).toBe(row.note)
      const stored = await runRow(view.id)
      expect(stored).toMatchObject({ kind: 'ideas', task_id: null, project_id: w.project.id })
      expect(stored.started_by).not.toBeNull()
    } else {
      if (
        row.status === 400 &&
        'note' in row.body &&
        (row.body as { note: string }).note.length > 1000
      )
        expect(response.json()).toMatchObject({
          error: 'validation_error',
          details: { field: 'note' },
        })
      expect(await db().selectFrom('runs').select('id').execute()).toHaveLength(0)
    }
  })

  it('answers 404 for an unknown project', async () => {
    expect((await request({}, 'NOPE')).statusCode).toBe(404)
  })
})

describe('one request in flight (AC5)', () => {
  it('lets exactly one of two simultaneous requests through on an idle project', async () => {
    await ideasWorld({ status: 'succeeded' })
    const [a, b] = await Promise.all([request({}), request({})])
    const codes = [a.statusCode, b.statusCode].sort()
    expect(codes).toEqual([201, 409])
    const loser = [a, b].find((r) => r.statusCode === 409)!.json()
    const winner = [a, b].find((r) => r.statusCode === 201)!.json()
    expect(loser).toMatchObject({ error: 'conflict', details: { reason: 'in_flight' } })
    expect(loser.details.run.id).toBe(winner.id)
    const flying = await db()
      .selectFrom('runs')
      .select('id')
      .where('kind', '=', 'ideas')
      .where('status', 'in', ['queued', 'running'])
      .execute()
    expect(flying).toHaveLength(1)
  })

  it.each(['queued', 'running'] as const)('refuses both while a run is %s', async (status) => {
    const w = await ideasWorld({ status })
    const [a, b] = await Promise.all([request({}), request({})])
    expect([a.statusCode, b.statusCode]).toEqual([409, 409])
    expect(a.json().details.run.id).toBe(w.runId)
  })

  it('numbers the next request 2 once the first has ended', async () => {
    const w = await ideasWorld({ status: 'running' })
    await db().updateTable('runs').set({ status: 'failed' }).where('id', '=', w.runId).execute()
    const response = await request({})
    expect(response.statusCode).toBe(201)
    expect(response.json().number).toBe(2)
  })
})

describe('GET /api/projects/:key/ideas (AC6)', () => {
  it('lists the requests, every idea whatever its outcome, and the helps', async () => {
    const w = await ideasWorld({ status: 'succeeded', note: 'speed' })
    const filed = await seedQueuedRun(db(), { projectKey: 'FIL' })
    const open = await seedIdea(w, { title: 'Open one', number: 1 })
    await seedIdea(w, {
      title: 'Filed one',
      number: 2,
      outcome: 'file',
      filedTaskId: filed.taskId,
    })
    const help = await app.inject({
      method: 'POST',
      url: `/api/projects/ASK/ideas/${open}/helps`,
      payload: { mode: 'advise' },
    })
    expect(help.statusCode).toBe(201)
    const view = (await app.inject({ method: 'GET', url: '/api/projects/ASK/ideas' })).json()
    expect(view.requests).toMatchObject([
      { number: 1, status: 'succeeded', note: 'speed', reason: null },
    ])
    expect(view.ideas.map((i: { title: string }) => i.title)).toEqual(['Open one', 'Filed one'])
    expect(view.ideas[0]).toMatchObject({
      run: { kind: 'ideas', number: 1 },
      offered: ['file', 'dismiss'],
      outcome: null,
    })
    expect(view.ideas[1]).toMatchObject({ outcome: 'file', offered: [] })
    expect(view.helps).toHaveLength(1)
    expect(view.helps[0].id).toBe(help.json().id)
  })

  it('returns three empty lists for a project with no ideas run', async () => {
    await seedProject(db(), { key: 'ASK' })
    const response = await app.inject({ method: 'GET', url: '/api/projects/ASK/ideas' })
    expect(response.json()).toEqual({ requests: [], ideas: [], helps: [] })
  })
})

describe('hosted mode (AC6, AC20, AC21)', () => {
  let hosted: FastifyInstance
  beforeAll(async () => {
    hosted = await buildTestApp({ config: { authMode: 'hosted' } })
  })
  afterAll(async () => {
    await hosted.close()
  })

  it('answers a non-member 404, a member the page, and the run to members only', async () => {
    const w = await ideasWorld({ status: 'running' })
    const member = await createUser('m@x.io')
    const stranger = await createUser('s@x.io')
    await addMember(w.project.id, member.id)
    const mine = await signIn(hosted, member.email)
    const theirs = await signIn(hosted, stranger.email)
    const get = (cookie: string, url: string) =>
      hosted.inject({ method: 'GET', url, headers: { cookie } })
    expect((await get(theirs, '/api/projects/ASK/ideas')).statusCode).toBe(404)
    expect((await get(mine, '/api/projects/ASK/ideas')).statusCode).toBe(200)
    expect((await get(mine, `/api/runs/${w.runId}`)).statusCode).toBe(200)
    expect((await get(theirs, `/api/runs/${w.runId}`)).statusCode).toBe(404)
  })

  it('streams ideas.updated to a member of its project and to nobody of another', async () => {
    const w = await ideasWorld({ status: 'running' })
    const member = await createUser('m@x.io')
    const stranger = await createUser('s@x.io')
    await addMember(w.project.id, member.id)
    await addMember(w.other.id, stranger.id)
    await hosted.listen({ port: 0, host: '127.0.0.1' })
    const address = hosted.server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const controller = new AbortController()
    const listen = async (email: string) => {
      const response = await fetch(`http://localhost:${address.port}/api/stream`, {
        headers: { cookie: await signIn(hosted, email) },
        signal: controller.signal,
      })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      const heard = { text: '' }
      void (async () => {
        for (;;) {
          const { value, done } = await reader
            .read()
            .catch(() => ({ value: undefined, done: true }))
          if (done) return
          heard.text += decoder.decode(value)
        }
      })()
      return heard
    }
    const mine = await listen(member.email)
    const theirs = await listen(stranger.email)
    await settleBus()
    await publish(db(), { topic: 'ideas.updated', key: 'ASK' })
    await publish(db(), { topic: 'resync' })
    await new Promise((done) => setTimeout(done, 500))
    controller.abort()
    expect(mine.text).toContain('event: ideas.updated')
    expect(theirs.text).toContain('event: resync')
    expect(theirs.text).not.toContain('ideas.updated')
  })
})

describe('the runner lane (AC7, AC8)', () => {
  it('claims the oldest queued ideas run with the project and no task', async () => {
    const w = await ideasWorld({ status: 'queued', note: 'speed' })
    const response = await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    const work = response.json().ideas
    expect(work.run).toMatchObject({ id: w.runId, number: 1, note: 'speed' })
    expect(work.project).toMatchObject({ key: 'ASK', base_branch: 'main' })
    expect(work.links.map((l: { key: string }) => l.key)).toEqual(['LNK'])
    expect(work).not.toHaveProperty('task')
    expect(await runRow(w.runId)).toMatchObject({ status: 'running', runner_id: 'r1' })
    expect((await runner_('claim', { runner_id: 'r1', wait_ms: 0 })).json().ideas).toBeNull()
  })

  it('is never taken by the main claim, even when it names every kind', async () => {
    const w = await ideasWorld({ status: 'queued' })
    for (const body of [
      { runner_id: 'r1', wait_ms: 0 },
      { runner_id: 'r1', wait_ms: 0, kinds: ['spec', 'delivery', 'title', 'rephrase'] },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/runner/claim',
        headers: runner,
        payload: body,
      })
      expect(response.json().work).toBeNull()
    }
    expect((await runRow(w.runId)).status).toBe('queued')
  })

  it('is claimed beside a spec or delivery run, which a main claim still takes', async () => {
    const w = await ideasWorld({ status: 'queued' })
    await seedQueuedRun(db(), { projectKey: 'DEL' })
    const main = await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: runner,
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
    expect(main.json().work.kind).toBe('start')
    expect((await runner_('claim', { runner_id: 'r1', wait_ms: 0 })).json().ideas.run.id).toBe(
      w.runId,
    )
  })

  it('fails a run the runner reports failed, with its reason, and never claims it again', async () => {
    const w = await ideasWorld({ status: 'queued' })
    await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    expect((await runner_(`${w.runId}/fail`, { reason: 'no checkout' })).statusCode).toBe(204)
    expect(await runRow(w.runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'no checkout',
      queued_at: null,
    })
    expect((await runner_('claim', { runner_id: 'r1', wait_ms: 0 })).json().ideas).toBeNull()
    const ended = await runner_('ended', { run_ids: [w.runId] })
    expect(ended.json().ended).toEqual([w.runId])
  })

  it('queues a released run again, claimable', async () => {
    const w = await ideasWorld({ status: 'queued' })
    await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    expect((await runner_(`${w.runId}/release`, { runner_id: 'r1' })).statusCode).toBe(204)
    expect(await runRow(w.runId)).toMatchObject({ status: 'queued', runner_id: null })
    expect((await runner_('claim', { runner_id: 'r2', wait_ms: 0 })).json().ideas.run.id).toBe(
      w.runId,
    )
  })

  it('heartbeats a run and tells a runner to stop one it does not hold', async () => {
    const w = await ideasWorld({ status: 'queued' })
    await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    expect(
      (await runner_('heartbeat', { runner_id: 'r1', run_ids: [w.runId] })).json().stop,
    ).toEqual([])
    expect(
      (await runner_('heartbeat', { runner_id: 'r2', run_ids: [w.runId] })).json().stop,
    ).toEqual([w.runId])
  })

  it('issues a token only for a running run, and the token ingests events with no run.event', async () => {
    const w = await ideasWorld({ status: 'queued' })
    expect((await runner_(`${w.runId}/tokens`, {})).statusCode).toBe(409)
    await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    const { token } = (await runner_(`${w.runId}/tokens`, {})).json()
    expect(hashToken(token)).toBeTruthy()
    const seen = observe()
    const response = await app.inject({
      method: 'POST',
      url: '/api/runner/events',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        events: [
          {
            id: crypto.randomUUID(),
            run_id: w.runId,
            phase_id: null,
            ts: new Date().toISOString(),
            type: 'message',
            agent: 'ideas',
            model: null,
            tool: null,
            target: null,
            status: null,
            duration_ms: null,
            usage: { input: 1, output: 1, cache_read: 0, cache_write: 0 },
            payload: { declared: true, summary: 'reading' },
          },
        ],
      },
    })
    expect(response.statusCode).toBe(200)
    await settleBus()
    seen.stop()
    expect(seen.messages.some((m) => m.topic === 'run.event')).toBe(false)
    expect(ideasUpdated(seen.messages)).toEqual([{ topic: 'ideas.updated', key: 'ASK' }])
  })

  it('ends a run the runner reports ended: succeeded for a suggested end', async () => {
    const w = await ideasWorld({ status: 'queued' })
    await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    const { token } = (await runner_(`${w.runId}/tokens`, {})).json()
    const end = (outcome: string, reason: string | null) =>
      app.inject({
        method: 'POST',
        url: '/api/runner/events',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          events: [
            {
              id: crypto.randomUUID(),
              run_id: w.runId,
              phase_id: null,
              ts: new Date().toISOString(),
              type: 'run_end',
              agent: null,
              model: null,
              tool: null,
              target: null,
              status: outcome,
              duration_ms: null,
              usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
              payload: { outcome, reason },
            },
          ],
        },
      })
    expect((await end('suggested', null)).statusCode).toBe(200)
    expect(await runRow(w.runId)).toMatchObject({ status: 'succeeded', queued_at: null })
  })
})

describe('the sweeper (AC8, AC20)', () => {
  it('fails an ideas run that stopped heartbeating, without a task lookup', async () => {
    const w = await ideasWorld({ status: 'running' })
    let now = new Date('2026-10-20T10:00:00Z')
    await db().updateTable('runs').set({ last_heartbeat_at: now }).execute()
    const sweep = new Sweeper(db(), () => now, 60_000, { warn: () => undefined })
    await sweep.tick() // arms
    now = new Date(now.getTime() + 60_000 + 31_000)
    const seen = observe()
    await sweep.tick()
    await settleBus()
    seen.stop()
    expect(await runRow(w.runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'the runner was lost',
      queued_at: null,
      pending: null,
    })
    expect(seen.messages.some((m) => m.topic === 'task.updated')).toBe(false)
    expect(ideasUpdated(seen.messages)).toEqual([{ topic: 'ideas.updated', key: 'ASK' }])
    expect((await runner_('claim', { runner_id: 'r1', wait_ms: 0 })).json().ideas).toBeNull()
  })
})

describe('what an ideas run is declared as (AC15)', () => {
  it('records Proposed and Filed messages with no task and no approval', async () => {
    const w = await ideasWorld({ status: 'running' })
    const out = await w.call('propose_task', {
      project: 'ask',
      title: 'Cache the plan',
      kind: 'improvement',
      description_md: IMPROVEMENT_DESCRIPTION,
      related: false,
    })
    expect(out.isError).toBe(false)
    const idea = await db().selectFrom('proposals').selectAll().executeTakeFirstOrThrow()
    expect(idea).toMatchObject({ task_id: null, approval_id: null, related: false })
    const settled = await app.inject({
      method: 'POST',
      url: `/api/projects/ASK/ideas/${idea.id}/settle`,
      payload: { variant: 'file' },
    })
    expect(settled.statusCode).toBe(200)
    const events = await db()
      .selectFrom('events')
      .select(['phase_id', 'type', 'payload'])
      .where('run_id', '=', w.runId)
      .orderBy('ts')
      .execute()
    const declared = (summary: string) => ({
      phase_id: w.phaseId,
      type: 'message',
      payload: { declared: true, summary },
    })
    expect(w.phaseId).not.toBeNull()
    expect(events).toMatchObject([
      declared('Proposed: Cache the plan'),
      declared('Filed ASK-1: Cache the plan'),
    ])
  })
})

describe('everything that reaches a run through its task tolerates one with none (AC20)', () => {
  it('leaves the ideas run out of a task’s cost and proposals', async () => {
    const w = await ideasWorld({ status: 'running' })
    const task = await seedQueuedRun(db(), { projectId: w.project.id })
    await seedIdea(w)
    const get = async (url: string) => (await app.inject({ method: 'GET', url })).json()
    const cost = () => get(`/api/tasks/${task.taskId}/costs`)
    const listed = async () =>
      (await get('/api/projects/ASK/tasks')).tasks.find((t: { id: string }) => t.id === task.taskId)
    const before = { task: await cost(), board: await listed() }
    await db()
      .insertInto('events')
      .values({
        id: crypto.randomUUID(),
        run_id: w.runId,
        phase_id: w.phaseId,
        ts: new Date(),
        type: 'message',
        agent: 'ideas',
        model: 'claude-sonnet-5',
        tool: null,
        target: null,
        status: null,
        duration_ms: null,
        input: 1_000_000,
        output: 1_000_000,
        cache_read: 0,
        cache_write: 0,
        payload: JSON.stringify({ summary: 'reading' }),
      })
      .execute()
    expect({ task: await cost(), board: await listed() }).toEqual(before)
    expect(await get(`/api/tasks/${task.taskId}/proposals`)).toEqual([])
  })

  it('serves the board, cost, proposals and the help claim beside an ideas run and its help', async () => {
    const w = await ideasWorld({ status: 'running' })
    const task = await seedQueuedRun(db(), { projectKey: 'ASK2' })
    const idea = await seedIdea(w)
    await app.inject({
      method: 'POST',
      url: `/api/projects/ASK/ideas/${idea}/helps`,
      payload: { mode: 'advise' },
    })
    for (const url of [
      '/api/projects/ASK/tasks',
      `/api/tasks/${task.taskId}/proposals`,
      `/api/tasks/${task.taskId}/helps`,
      '/api/projects',
      '/api/runs?limit=5',
    ]) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode, url).toBeLessThan(500)
    }
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/runner/helps/claim',
      headers: runner,
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
    expect(claimed.statusCode).toBe(200)
    expect(claimed.json().help.run.task).toBeNull()
    expect(claimed.json().help.run.project.key).toBe('ASK')
    const sweep = new Sweeper(db(), () => new Date(), 60_000, { warn: () => undefined })
    await expect(sweep.tick()).resolves.toBeDefined()
    await addIdeasRun(w.project.id, { status: 'failed', number: 2 })
  })
})

describe('notices (AC21)', () => {
  it('publishes ideas.updated for a request, a claim and an idea settled, and none on a rollback', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const seen = observe()
    const made = await request({})
    expect(made.statusCode).toBe(201)
    await runner_('claim', { runner_id: 'r1', wait_ms: 0 })
    await settleBus()
    const afterClaim = ideasUpdated(seen.messages).length
    expect(afterClaim).toBeGreaterThanOrEqual(2)
    const idea = await seedIdea(w)
    await app.inject({
      method: 'POST',
      url: `/api/projects/ASK/ideas/${idea}/settle`,
      payload: { variant: 'dismiss' },
    })
    await settleBus()
    expect(ideasUpdated(seen.messages).length).toBeGreaterThan(afterClaim)
    const before = ideasUpdated(seen.messages).length
    await request({})
    await settleBus()
    seen.stop()
    // a refused request is rolled back: no notice
    expect(ideasUpdated(seen.messages).length).toBe(before)
    expect(ideasUpdated(seen.messages).every((m) => m.key === 'ASK')).toBe(true)
  })
})

describe('every change to an ideas run tells its project’s page (AC21)', () => {
  const event = async (runId: string) => {
    const { token } = (await runner_(`${runId}/tokens`, {})).json()
    return app.inject({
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
  }
  const press = (idea: string) =>
    app.inject({
      method: 'POST',
      url: `/api/projects/ASK/ideas/${idea}/helps`,
      payload: { mode: 'advise' },
    })
  const claimHelp = () =>
    app.inject({
      method: 'POST',
      url: '/api/runner/helps/claim',
      headers: runner,
      payload: { runner_id: 'r1', wait_ms: 0 },
    })

  type World = Awaited<ReturnType<typeof ideasWorld>>
  const rows: {
    name: string
    before?: (w: World) => Promise<unknown>
    act: (w: World) => Promise<unknown>
  }[] = [
    { name: 'a run that ends', act: (w) => event(w.runId) },
    {
      name: 'an idea proposed',
      act: (w) =>
        w.call('propose_task', {
          project: 'ask',
          title: 'Cache the plan',
          kind: 'improvement',
          description_md: IMPROVEMENT_DESCRIPTION,
          related: false,
        }),
    },
    { name: 'an idea help asked', act: async (w) => press(await seedIdea(w)) },
    {
      name: 'an idea help claimed',
      before: async (w) => press(await seedIdea(w)),
      act: () => claimHelp(),
    },
  ]
  it.each(rows)('publishes ideas.updated for $name', async (row) => {
    const w = await ideasWorld({ status: 'running' })
    await row.before?.(w)
    await settleBus()
    const seen = observe()
    await row.act(w)
    await settleBus()
    seen.stop()
    expect(ideasUpdated(seen.messages)).toContainEqual({ topic: 'ideas.updated', key: 'ASK' })
  })
})

describe('a project’s path is held while an ideas run is in flight', () => {
  it('refuses a change of repo_path with run_in_flight, and allows it once the run ended', async () => {
    const w = await ideasWorld({ status: 'running' })
    const patch = () =>
      app.inject({
        method: 'PATCH',
        url: '/api/projects/ASK',
        payload: { repo_path: '/repos/elsewhere' },
      })
    const refused = await patch()
    expect(refused.statusCode).toBe(409)
    expect(refused.json().details.reason).toBe('run_in_flight')
    await db().updateTable('runs').set({ status: 'failed' }).where('id', '=', w.runId).execute()
    // The change is then judged on its path alone, not held by the run.
    expect((await patch()).statusCode).not.toBe(409)
  })
})
