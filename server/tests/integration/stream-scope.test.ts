import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
import { seedQueuedRun } from './fixtures.js'
import { publish } from '../../src/shared/bus.js'

let app: FastifyInstance
let base: string

beforeAll(async () => {
  await resetDb()
  app = await buildTestApp({ config: { authMode: 'hosted' } })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://localhost:${address.port}`
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

describe('GET /api/stream in hosted mode (AC16)', () => {
  it('sends a connection only the messages about its projects, decided as each arrives', async () => {
    const user = await createUser('a@x.io')
    const mine = await seedQueuedRun(getTestDb(), { projectKey: 'AAA' })
    const other = await seedQueuedRun(getTestDb(), { projectKey: 'BBB' })
    await addMember(mine.projectId, user.id)
    const cookie = await signIn(app, user.email)

    const controller = new AbortController()
    const response = await fetch(`${base}/api/stream`, {
      headers: { cookie },
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }))
        if (done) return
        text += decoder.decode(value)
      }
    })()
    const settle = (ms: number) => new Promise((done) => setTimeout(done, ms))
    await new Promise((done) => setTimeout(done, 100))
    const db = getTestDb()
    await publish(db, { topic: 'task.updated', taskId: mine.taskId })
    await publish(db, { topic: 'task.updated', taskId: other.taskId })
    await publish(db, { topic: 'resync' })
    await settle(500)
    expect(text).toContain(`"taskId":"${mine.taskId}"`)
    expect(text).not.toContain(other.taskId)
    expect(text).toContain('event: resync')

    await db.deleteFrom('project_members').where('user_id', '=', user.id).execute()
    await publish(db, { topic: 'task.updated', taskId: mine.taskId })
    await publish(db, { topic: 'resync' })
    const before = text.length
    await settle(500)
    controller.abort()
    expect(text.slice(before)).not.toContain(mine.taskId)
  })
})
