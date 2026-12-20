import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { ideasWorld, seedIdea, toolNames, toolsForProject } from './ideas-world.js'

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
const press = (id: string, body: unknown = { mode: 'advise' }, key = 'ASK') =>
  app.inject({
    method: 'POST',
    url: `/api/projects/${key}/ideas/${id}/helps`,
    payload: body as object,
  })
const settle = (id: string, variant: string) =>
  app.inject({
    method: 'POST',
    url: `/api/projects/ASK/ideas/${id}/settle`,
    payload: { variant },
  })

describe('asking for help with an idea (AC18)', () => {
  it('queues a proposal help on a run with the project and no task', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    const response = await press(id)
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({
      decision: 'proposal',
      mode: 'advise',
      status: 'queued',
      subject: { proposal_id: id },
    })
    const run = await db()
      .selectFrom('runs')
      .innerJoin('helps', 'helps.run_id', 'runs.id')
      .select(['runs.task_id', 'runs.project_id', 'runs.kind'])
      .executeTakeFirstOrThrow()
    expect(run).toEqual({ task_id: null, project_id: w.project.id, kind: 'help' })
    const again = await press(id)
    expect(again.json().id).toBe(response.json().id)
    expect(await db().selectFrom('helps').select('id').execute()).toHaveLength(1)
  })

  it('is not offered for a settled idea, and retires the earlier help', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    await press(id)
    await settle(id, 'dismiss')
    const late = await press(id)
    expect(late.statusCode).toBe(409)
    expect(late.json().details.reason).toBe('not_offered')
    const help = await db().selectFrom('helps').selectAll().executeTakeFirstOrThrow()
    expect(help.status).toBe('stopped')
  })

  it.each([
    { name: 'another mode', body: { mode: 'suggest' } },
    { name: 'an extra field', body: { mode: 'advise', x: 1 } },
    { name: 'no mode', body: {} },
  ])('answers 400 to $name', async ({ body }) => {
    const w = await ideasWorld({ status: 'succeeded' })
    expect((await press(await seedIdea(w), body)).statusCode).toBe(400)
  })

  it('answers not_offered for an unknown idea and for another project’s', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    expect((await press(crypto.randomUUID())).statusCode).toBe(409)
    expect((await press(id, { mode: 'advise' }, 'LNK')).statusCode).toBe(409)
  })
})

describe('what an idea’s helper reads (AC19)', () => {
  async function claimed() {
    const w = await ideasWorld({ status: 'running', note: 'speed' })
    const id = await seedIdea(w)
    await press(id)
    const claim = await app.inject({
      method: 'POST',
      url: '/api/runner/helps/claim',
      headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
    const work = claim.json().help
    const help = await db().selectFrom('helps').selectAll().executeTakeFirstOrThrow()
    return { w, id, work, help }
  }

  it('hands the runner the project and the ideas run, and no task', async () => {
    const { work } = await claimed()
    expect(work.run.task).toBeNull()
    expect(work.run.project).toMatchObject({ key: 'ASK' })
    expect(work.run.ideas_run).toEqual({ number: 1 })
    expect(work.decision_work).toMatchObject({ base_branch: 'main', checkout: { source: 'base' } })
  })

  it('answers get_decision with the idea, its ideas run, its note and offered', async () => {
    const { w, id, help } = await claimed()
    const call = await toolsForProject(help.run_id, w.project.id, { helpId: help.id })
    const out = JSON.parse((await call('get_decision')).text)
    expect(out).toMatchObject({
      decision: 'proposal',
      project: { key: 'ASK' },
      proposal: { id, title: 'Cache the plan' },
      ideas_run: { number: 1, note: 'speed' },
      offered: ['file', 'dismiss'],
    })
    expect(out).not.toHaveProperty('task')
  })

  it('returns at most the newest 300 entries of the ideas run’s phase', async () => {
    const { w, help } = await claimed()
    const rows = Array.from({ length: 320 }, (_, n) => ({
      id: crypto.randomUUID(),
      run_id: w.runId,
      phase_id: w.phaseId,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
      type: 'message' as const,
      agent: 'ideas',
      model: null,
      tool: null,
      target: null,
      status: null,
      duration_ms: null,
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      payload: JSON.stringify({ declared: true, summary: `step ${n}` }),
    }))
    await db().insertInto('events').values(rows).execute()
    const call = await toolsForProject(help.run_id, w.project.id, { helpId: help.id })
    const record = JSON.parse((await call('get_phase_record')).text)
    expect(record.entries).toHaveLength(300)
    expect(record.entries.at(-1).summary).toBe('step 319')
    expect(record.earlier_left_out).toBeGreaterThanOrEqual(20)
  })

  it('lists no task tool on the help’s token, and answers each tool without throwing', async () => {
    const { w, help } = await claimed()
    const names = await toolNames(help.run_id, w.project.id, help.id)
    for (const gone of ['get_task', 'get_spec', 'request_approval', 'save_plan', 'propose_task'])
      expect(names).not.toContain(gone)
    expect(names).toEqual(
      expect.arrayContaining([
        'get_decision',
        'get_phase_record',
        'list_tasks',
        'save_help_result',
      ]),
    )
    const call = await toolsForProject(help.run_id, w.project.id, { helpId: help.id })
    for (const name of names) {
      const args: Record<string, unknown> =
        name === 'list_tasks' ? { project: 'ASK' } : name === 'read_task' ? { key: 'ASK-1' } : {}
      const out = await call(name, args)
      expect(out.text, name).not.toMatch(/TypeError|Cannot read|MCP error|taskId/)
    }
  })

  it('saves a result that names a variant the idea offers', async () => {
    const { w, help } = await claimed()
    const call = await toolsForProject(help.run_id, w.project.id, { helpId: help.id })
    const bad = await call('save_help_result', {
      variant: 'workaround',
      reasoning: 'r',
      unsure: 'u',
    })
    expect(bad.text).toContain('not saved')
    const ok = await call('save_help_result', { variant: 'file', reasoning: 'r', unsure: 'u' })
    expect(ok.isError).toBe(false)
    expect((await db().selectFrom('helps').select('status').executeTakeFirstOrThrow()).status).toBe(
      'succeeded',
    )
  })
})
