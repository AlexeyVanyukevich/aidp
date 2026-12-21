import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { registerBoardTools } from '../../src/modules/mcp/board-tools.js'
import { GOOD_SPEC, seedProject, seedTask } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'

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

const VALID = `${GOOD_SPEC}## Project commands\n- Setup: none\n- Test tests (default): \`npm test\`\n`
const MISSING = 'The spec needs a ## Project commands section.'

async function tools(taskId: string, runId: string, helpId: string | null) {
  const server = new McpServer({ name: 'board', version: '1.0.0' })
  registerBoardTools(server, { db: db(), runId, taskId, helpId, clock: () => new Date() })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(b)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const out = (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[]
    }
    return out.content[0]!.text
  }
}

/** A task with a running spec run, as a Start task is while its first spec is drafted. */
async function drafting(start: boolean) {
  const project = await seedProject(db())
  const task = await seedTask(db(), project.id, { state: 'spec_draft' })
  await db().updateTable('tasks').set({ start }).where('id', '=', task.id).execute()
  const run = await db()
    .insertInto('runs')
    .values({ task_id: task.id, kind: 'spec', number: 1, spec_version: null, status: 'running' })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db()
    .insertInto('phases')
    .values({
      id: crypto.randomUUID(),
      run_id: run.id,
      name: 'spec',
      attempt: 1,
      agent: 'spec-writer',
      model: 'm',
      status: 'running',
      started_at: new Date(),
    })
    .execute()
  return { taskId: task.id, runId: run.id }
}

const review = (taskId: string) =>
  db().updateTable('tasks').set({ state: 'spec_review' }).where('id', '=', taskId).execute()

const specs = async (taskId: string) =>
  (await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/specs` })).json() as {
    id: string
    lint: { findings: { code: string }[]; approvable: boolean }
  }[]

const approve = (specId: string) =>
  app.inject({ method: 'POST', url: `/api/specs/${specId}/approve` })

describe('a Start task’s spec without ## Project commands (AC10)', () => {
  it('is named by save_spec, the spec view, a hand save and get_decision, and refused', async () => {
    const { taskId, runId } = await drafting(true)
    const call = await tools(taskId, runId, null)
    expect(await call('save_spec', { body_md: GOOD_SPEC })).toContain(`- ${MISSING}`)

    const [drafted] = await specs(taskId)
    expect(drafted!.lint.findings).toEqual([{ code: 'no_project_commands' }])
    expect(drafted!.lint.approvable).toBe(false)

    await db().updateTable('runs').set({ status: 'succeeded' }).where('id', '=', runId).execute()
    await review(taskId)
    const saved = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/specs`,
      payload: { body_md: `${GOOD_SPEC}\n` },
    })
    expect(saved.statusCode).toBe(201)
    expect(saved.json().lint.findings).toEqual([{ code: 'no_project_commands' }])

    const help = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/helps`,
      payload: { decision: 'spec_review', mode: 'review' },
    })
    expect(help.statusCode).toBe(201)
    const helpId = help.json().id as string
    await db()
      .updateTable('helps')
      .set({ status: 'running', runner_id: 'r1' })
      .where('id', '=', helpId)
      .execute()
    const record = JSON.parse(await (await tools(taskId, runId, helpId))('get_decision'))
    expect(record.lint.findings).toEqual([MISSING])
    expect(record.lint.approvable).toBe(false)

    const refused = await approve(saved.json().id as string)
    expect(refused.statusCode).toBe(400)
    expect(refused.json().details.findings).toEqual([{ code: 'no_project_commands' }])
  })

  it('is approved once the section is valid', async () => {
    const { taskId, runId } = await drafting(true)
    const call = await tools(taskId, runId, null)
    expect(await call('save_spec', { body_md: VALID })).toContain('Lint: clean.')
    await review(taskId)
    const [spec] = await specs(taskId)
    expect(spec!.lint).toMatchObject({ findings: [], approvable: true })
    expect((await approve(spec!.id)).statusCode).toBe(200)
  })

  it('is approved on a task that is not a Start task', async () => {
    const { taskId, runId } = await drafting(false)
    const call = await tools(taskId, runId, null)
    expect(await call('save_spec', { body_md: GOOD_SPEC })).toContain('Lint: clean.')
    await review(taskId)
    const [spec] = await specs(taskId)
    expect((await approve(spec!.id)).statusCode).toBe(200)
  })
})
