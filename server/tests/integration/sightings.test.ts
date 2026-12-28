import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'

let app: FastifyInstance
const start = new Date('2026-10-20T10:00:00Z')
let now = start

beforeAll(async () => {
  app = await buildTestApp({ clock: () => now })
})
beforeEach(async () => {
  await resetDb()
  now = start
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()

const call = (url: string, payload: object) =>
  app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
    payload,
  })

const sightings = () =>
  db().selectFrom('runner_sightings').select(['runner_id', 'last_seen_at']).execute()

const routes: { url: string; body: object }[] = [
  { url: '/api/runner/claim', body: { wait_ms: 0 } },
  { url: '/api/runner/heartbeat', body: { run_ids: [] } },
  { url: '/api/runner/helps/claim', body: { wait_ms: 0 } },
  { url: '/api/runner/helps/heartbeat', body: { help_ids: [] } },
  { url: '/api/runner/ideas/claim', body: { wait_ms: 0 } },
  { url: '/api/runner/ideas/heartbeat', body: { run_ids: [] } },
  { url: '/api/runner/mockups/claim', body: { wait_ms: 0 } },
  { url: '/api/runner/mockups/heartbeat', body: { run_ids: [] } },
]

describe('a local board records when it hears from a runner', () => {
  it.each(routes)('on $url (AC5)', async ({ url, body }) => {
    const runnerId = `runner of ${url}`
    expect((await call(url, { runner_id: runnerId, ...body })).statusCode).toBe(200)
    expect(await sightings()).toEqual([{ runner_id: runnerId, last_seen_at: start }])

    now = new Date(start.getTime() + 30_000)
    expect((await call(url, { runner_id: runnerId, ...body })).statusCode).toBe(200)
    expect(await sightings()).toEqual([{ runner_id: runnerId, last_seen_at: now }])
  })

  it('when a claim arrives, not when its wait ends (AC6)', async () => {
    let answered = false
    const claim = call('/api/runner/claim', { runner_id: 'r1', wait_ms: 3_000 }).then((reply) => {
      answered = true
      return reply
    })
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    const seen = await sightings()
    const stillWaiting = !answered
    await claim
    expect(stillWaiting).toBe(true)
    expect(seen).toEqual([{ runner_id: 'r1', last_seen_at: start }])
  })

  it('accepts every one of a new runner’s first claims sent at once', async () => {
    const claim = (url: string) => call(url, { runner_id: 'new', wait_ms: 0 })
    const claims = [
      '/api/runner/claim',
      '/api/runner/helps/claim',
      '/api/runner/ideas/claim',
      '/api/runner/mockups/claim',
    ]
    const replies = await Promise.all([...claims, ...claims, ...claims].map(claim))
    expect(replies.map((reply) => reply.statusCode)).toEqual(replies.map(() => 200))
    expect(await sightings()).toEqual([{ runner_id: 'new', last_seen_at: start }])
  })
})
