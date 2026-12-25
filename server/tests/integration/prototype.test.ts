import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { GOOD_SPEC, seedProject, seedQueuedRun, seedTask } from './fixtures.js'

let app: FastifyInstance
let base: string

beforeAll(async () => {
  app = await buildTestApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://127.0.0.1:${address.port}`
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const auth = { authorization: `Bearer ${TEST_RUNNER_KEY}` }
const PAGE = '<main><h1>One</h1></main>'
const STATES = ['default', 'empty']

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as { type: string; text: string }[]).map((c) => c.text).join('\n')

async function connect(runId: string): Promise<Client> {
  const token = (
    await app.inject({ method: 'POST', url: `/api/runner/runs/${runId}/tokens`, headers: auth })
  ).json().token as string
  const client = new Client({ name: 'test', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  await client.connect(transport as Transport)
  return client
}

/** A running spec run of a task that holds `versions` earlier versions, and its client. */
async function specSession(versions = 0) {
  const db = getTestDb()
  const { id: projectId } = await seedProject(db)
  const { id: taskId } = await seedTask(db, projectId, { state: 'spec_draft' })
  for (let version = 1; version <= versions; version++)
    await db
      .insertInto('specs')
      .values({ task_id: taskId, version, body_md: `v${version}`, status: 'draft', criteria: null })
      .execute()
  const { id: runId } = await db
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'spec',
      number: 1,
      spec_version: versions === 0 ? null : versions,
      status: 'running',
      started_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('phases')
    .values({
      id: crypto.randomUUID(),
      run_id: runId,
      name: 'spec',
      attempt: 1,
      agent: 'spec-writer',
      model: 'opus',
      status: 'running',
      started_at: new Date(),
    })
    .execute()
  return { taskId, runId, client: await connect(runId) }
}

/** A claimed delivery run with a running Plan phase, and a client holding its token. */
async function deliverySession() {
  const seeded = await seedQueuedRun(getTestDb())
  await app.inject({
    method: 'POST',
    url: '/api/runner/claim',
    headers: auth,
    payload: { runner_id: 'r1' },
  })
  await getTestDb()
    .insertInto('phases')
    .values({
      id: crypto.randomUUID(),
      run_id: seeded.runId,
      name: 'plan',
      attempt: 1,
      agent: 'planner',
      model: 'm',
      status: 'running',
      started_at: new Date(),
    })
    .execute()
  return connect(seeded.runId)
}

/** A task in Spec review holding `versions` draft versions, and no run. */
async function reviewTask(versions: number) {
  const db = getTestDb()
  const { id: projectId } = await seedProject(db)
  const { id: taskId } = await seedTask(db, projectId, { state: 'spec_review' })
  for (let version = 1; version <= versions; version++)
    await db
      .insertInto('specs')
      .values({ task_id: taskId, version, body_md: GOOD_SPEC, status: 'draft', criteria: null })
      .execute()
  return taskId
}

const save = (client: Client, html: string, states = STATES) =>
  client.callTool({ name: 'save_prototype', arguments: { html, states, kit_gaps: [] } })
const specId = async (taskId: string, version: number) =>
  (
    await getTestDb()
      .selectFrom('specs')
      .select('id')
      .where('task_id', '=', taskId)
      .where('version', '=', version)
      .executeTakeFirstOrThrow()
  ).id
const rows = () => getTestDb().selectFrom('spec_prototypes').selectAll().execute()
const insertPrototype = (id: string, html = PAGE) =>
  getTestDb()
    .insertInto('spec_prototypes')
    .values({
      spec_id: id,
      html,
      states: JSON.stringify(STATES),
      kit_gaps: JSON.stringify(['Tabs']),
    })
    .execute()

describe('spec_prototypes (AC1)', () => {
  it('holds one row per spec, refuses a second, and goes with its spec', async () => {
    const { taskId } = await specSession(1)
    const id = await specId(taskId, 1)
    await insertPrototype(id)
    expect(await rows()).toHaveLength(1)
    await expect(insertPrototype(id)).rejects.toThrow(/duplicate key/)
    await sql`delete from specs where id = ${id}`.execute(getTestDb())
    expect(await rows()).toHaveLength(0)
  })
})

describe('save_prototype (AC2, AC4)', () => {
  it('writes the one prototype of the run’s own version, replacing the earlier', async () => {
    const { client, taskId } = await specSession()
    await client.callTool({ name: 'save_spec', arguments: { body_md: GOOD_SPEC } })
    expect(text(await save(client, '<p>first</p>'))).toBe('Saved prototype for v1.')
    expect(text(await save(client, PAGE))).toBe('Saved prototype for v1.')
    expect(await rows()).toEqual([
      expect.objectContaining({
        spec_id: await specId(taskId, 1),
        html: PAGE,
        states: STATES,
        kit_gaps: [],
      }),
    ])
  })

  it('is refused before the run has saved a spec', async () => {
    const { client } = await specSession(1)
    const result = await save(client, PAGE)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Save the spec first with save_spec')
    expect(await rows()).toHaveLength(0)
  })

  it('is refused in a delivery run', async () => {
    const client = await deliverySession()
    const result = await save(client, PAGE)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('belongs to a spec run')
    expect(await rows()).toHaveLength(0)
  })

  it.each([
    ['a script', '<p>x</p><script>1</script>'],
    ['60,001 characters', 'x'.repeat(60_001)],
  ])('refuses %s and writes no row', async (_name, html) => {
    const { client } = await specSession()
    await client.callTool({ name: 'save_spec', arguments: { body_md: GOOD_SPEC } })
    const result = await save(client, html)
    expect(result.isError).toBe(true)
    expect(await rows()).toHaveLength(0)
  })
})

describe('get_prototype (AC5)', () => {
  it('reads the earlier version’s page before the run saves, and none after', async () => {
    const { client, taskId } = await specSession(1)
    await insertPrototype(await specId(taskId, 1))
    expect(
      JSON.parse(text(await client.callTool({ name: 'get_prototype', arguments: {} }))),
    ).toEqual({ version: 1, html: PAGE, states: STATES, kit_gaps: ['Tabs'] })
    await client.callTool({ name: 'save_spec', arguments: { body_md: GOOD_SPEC } })
    expect(text(await client.callTool({ name: 'get_prototype', arguments: {} }))).toMatch(
      /latest version has no prototype/,
    )
  })

  it('is refused in a delivery run', async () => {
    const client = await deliverySession()
    expect((await client.callTool({ name: 'get_prototype', arguments: {} })).isError).toBe(true)
  })
})

describe('GET /api/specs/:id/prototype (AC6, AC7, AC8)', () => {
  const get = (id: string) => app.inject({ method: 'GET', url: `/api/specs/${id}/prototype` })

  it('survives approval of its version', async () => {
    const taskId = await reviewTask(1)
    const id = await specId(taskId, 1)
    await insertPrototype(id)
    const approved = await app.inject({ method: 'POST', url: `/api/specs/${id}/approve` })
    expect(approved.statusCode).toBe(200)
    expect(await rows()).toHaveLength(1)
    expect((await get(id)).json()).toEqual({ html: PAGE, states: STATES, kit_gaps: ['Tabs'] })
  })

  it('gives a version a run saves no prototype', async () => {
    const { client, taskId } = await specSession(1)
    await insertPrototype(await specId(taskId, 1))
    await client.callTool({ name: 'save_spec', arguments: { body_md: GOOD_SPEC } })
    const response = await get(await specId(taskId, 2))
    expect(response.statusCode).toBe(404)
    expect(response.json().error).toBe('not_found')
  })

  it('gives a version saved by hand no prototype', async () => {
    const taskId = await reviewTask(1)
    await insertPrototype(await specId(taskId, 1))
    const saved = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/specs`,
      payload: { body_md: GOOD_SPEC },
    })
    expect(saved.statusCode).toBe(201)
    const response = await get(await specId(taskId, 2))
    expect(response.statusCode).toBe(404)
    expect(response.json().error).toBe('not_found')
  })
})

describe('the claim (AC9)', () => {
  const claimed = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: auth,
      payload: { runner_id: 'r1' },
    })
    return response.json().work.run.spec as { prototype: unknown }
  }

  it('carries the approved version’s prototype', async () => {
    const seeded = await seedQueuedRun(getTestDb())
    await insertPrototype(await specId(seeded.taskId, 1))
    expect((await claimed()).prototype).toEqual({
      html: PAGE,
      states: STATES,
      kit_gaps: ['Tabs'],
    })
  })

  it('carries null for a version with none', async () => {
    await seedQueuedRun(getTestDb())
    expect((await claimed()).prototype).toBeNull()
  })
})
