import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { BoardMessage } from '../../src/shared/bus.js'
import { ProposalService } from '../../src/modules/proposals/proposal.service.js'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { ideasWorld, seedIdea } from './ideas-world.js'
import { seedTask } from './fixtures.js'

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
const settle = (key: string, id: string, body: unknown, a: FastifyInstance = app) =>
  a.inject({
    method: 'POST',
    url: `/api/projects/${key}/ideas/${id}/settle`,
    payload: body as object,
  })
const settleMs = () => new Promise((done) => setTimeout(done, 150))

describe('filing an idea (AC16)', () => {
  const rows = [
    {
      name: 'an improvement',
      kind: 'improvement' as const,
      line: 'Improvement proposed by an ideas request on ASK, Ideas run 1; filed by the owner.',
    },
    {
      name: 'a finding',
      kind: 'finding' as const,
      line: 'Proposed by an ideas request on ASK, Ideas run 1; filed by the owner.',
    },
  ]
  it.each(rows)('puts $name at the bottom of the Backlog with its line', async (row) => {
    const w = await ideasWorld({ status: 'succeeded' })
    await seedTask(db(), w.project.id, {
      number: 1,
      title: 'Existing',
      state: 'backlog',
      position: 5,
    })
    const id = await seedIdea(w, { kind: row.kind })
    const response = await settle('ASK', id, { variant: 'file' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ outcome: 'file', filed_task: { key: 'ASK-2' } })
    const task = await db()
      .selectFrom('tasks')
      .selectAll()
      .where('project_id', '=', w.project.id)
      .where('number', '=', 2)
      .executeTakeFirstOrThrow()
    expect(task.title).toBe('Cache the plan')
    expect(task.position).toBeGreaterThan(5)
    expect(task.description_md.endsWith(`\n\n${row.line}`)).toBe(true)
    const idea = await db()
      .selectFrom('proposals')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    expect(idea).toMatchObject({ outcome: 'file', filed_task_id: task.id })
    expect(idea.settled_at).not.toBeNull()
  })

  it('retires the idea’s help, and publishes task.updated and ideas.updated at commit', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    const help = await app.inject({
      method: 'POST',
      url: `/api/projects/ASK/ideas/${id}/helps`,
      payload: { mode: 'advise' },
    })
    expect(help.statusCode).toBe(201)
    const messages: BoardMessage[] = []
    const stop = app.bus.subscribe((m) => messages.push(m))
    await settle('ASK', id, { variant: 'file' })
    await settleMs()
    stop()
    expect(messages.some((m) => m.topic === 'task.updated')).toBe(true)
    expect(messages).toContainEqual({ topic: 'ideas.updated', key: 'ASK' })
    const row = await db().selectFrom('helps').selectAll().executeTakeFirstOrThrow()
    expect(row.status).toBe('stopped')
  })

  it('publishes nothing and files nothing when the transaction is rolled back', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    const messages: BoardMessage[] = []
    const stop = app.bus.subscribe((m) => messages.push(m))
    await expect(
      new ProposalService(db(), () => new Date()).settleIdea(w.project.id, id, 'file', {
        beforeCommit: async () => {
          throw new Error('forced')
        },
      }),
    ).rejects.toThrow('forced')
    await settleMs()
    stop()
    expect(
      messages.filter((m) => m.topic === 'task.updated' || m.topic === 'ideas.updated'),
    ).toEqual([])
    expect(await db().selectFrom('tasks').select('id').execute()).toHaveLength(0)
    expect(
      (await db().selectFrom('proposals').select('outcome').executeTakeFirstOrThrow()).outcome,
    ).toBeNull()
  })
})

describe('settling an idea (AC17)', () => {
  it('dismisses without making a task', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    const response = await settle('ASK', id, { variant: 'dismiss' })
    expect(response.json()).toMatchObject({ outcome: 'dismiss' })
    expect(await db().selectFrom('tasks').select('id').execute()).toHaveLength(0)
  })

  const refused: { name: string; body: object; status: number; reason?: string }[] = [
    { name: 'a workaround', body: { variant: 'workaround' }, status: 409, reason: 'not_offered' },
    { name: 'a wait', body: { variant: 'wait' }, status: 409, reason: 'not_offered' },
    { name: 'an unknown variant', body: { variant: 'other' }, status: 400 },
    { name: 'an extra field', body: { variant: 'file', x: 1 }, status: 400 },
  ]
  it.each(refused)('refuses $name', async (row) => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    const response = await settle('ASK', id, row.body)
    expect(response.statusCode).toBe(row.status)
    if (row.reason !== undefined) expect(response.json().details.reason).toBe(row.reason)
  })

  it('refuses a second settle as settled', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    await settle('ASK', id, { variant: 'dismiss' })
    const again = await settle('ASK', id, { variant: 'dismiss' })
    expect(again.statusCode).toBe(409)
    expect(again.json().details.reason).toBe('settled')
  })

  it('answers 404 for an idea of another project, and for the task route', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    const id = await seedIdea(w)
    expect((await settle('LNK', id, { variant: 'dismiss' })).statusCode).toBe(404)
    const task = await seedTask(db(), w.project.id, { number: 1 })
    const viaTask = await app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/proposals/${id}/settle`,
      payload: { variant: 'dismiss' },
    })
    expect(viaTask.statusCode).toBe(404)
  })

  it('refuses a title that now equals a task, naming its key and state', async () => {
    const w = await ideasWorld({ status: 'succeeded' })
    await seedTask(db(), w.project.id, { number: 7, title: ' cache the PLAN ', state: 'done' })
    const id = await seedIdea(w)
    const response = await settle('ASK', id, { variant: 'file' })
    expect(response.statusCode).toBe(409)
    expect(response.json().details).toMatchObject({
      reason: 'duplicate',
      key: 'ASK-7',
      state: 'done',
    })
  })

  it('answers 404 to a requester who is not a member of the target project, in hosted mode', async () => {
    const hosted = await buildTestApp({ config: { authMode: 'hosted' } })
    try {
      const w = await ideasWorld({ status: 'succeeded' })
      const user = await createUser('m@x.io')
      await addMember(w.project.id, user.id)
      const cookie = await signIn(hosted, user.email)
      const id = await seedIdea(w, { target: w.other.id })
      const response = await hosted.inject({
        method: 'POST',
        url: `/api/projects/ASK/ideas/${id}/settle`,
        headers: { cookie },
        payload: { variant: 'file' },
      })
      expect(response.statusCode).toBe(404)
      expect(await db().selectFrom('tasks').select('id').execute()).toHaveLength(0)
    } finally {
      await hosted.close()
    }
  })
})
