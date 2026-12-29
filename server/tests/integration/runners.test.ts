import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { hashToken } from '../../src/shared/tokens.js'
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
} from './helpers.js'
import { seedQueuedRun } from './fixtures.js'

let hosted: FastifyInstance
let local: FastifyInstance
let now = new Date('2026-10-11T10:00:00Z')

beforeAll(async () => {
  hosted = await buildTestApp({ clock: () => now, config: { authMode: 'hosted' } })
  local = await buildTestApp()
})
beforeEach(async () => {
  await resetDb()
  now = new Date('2026-10-11T10:00:00Z')
})
afterAll(async () => {
  await hosted.close()
  await local.close()
  await closeTestDb()
})

const ZERO = '00000000-0000-4000-8000-000000000000'

async function world() {
  const a = await createUser('a@x.io')
  const b = await createUser('b@x.io')
  await createProject('PAY', a.id)
  await createProject('SHOP', b.id)
  return { a, b, cookieA: await signIn(hosted, a.email), cookieB: await signIn(hosted, b.email) }
}

const call = (
  cookie: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) =>
  hosted.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload }),
  })

const rows = () => getTestDb().selectFrom('runners').selectAll().execute()

describe('registering a runner (AC3)', () => {
  it('answers the key once and stores only its hash', async () => {
    const w = await world()
    const added = await call(w.cookieA, 'POST', '/api/runners', {
      name: '  laptop  ',
      projects: ['PAY'],
    })
    expect(added.statusCode).toBe(201)
    const { key, runner } = added.json()
    expect(runner).toMatchObject({
      name: 'laptop',
      projects: ['PAY'],
      connected: false,
      last_seen_at: null,
      unfinished_runs: 0,
    })
    const [row] = await rows()
    expect(row?.key_hash).toBe(hashToken(key))
    expect(JSON.stringify(row)).not.toContain(key)
    const list = await call(w.cookieA, 'GET', '/api/runners')
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual([runner])
    expect(list.body).not.toContain(key)
    expect(list.body).not.toContain(hashToken(key))
    expect((await call(w.cookieB, 'GET', '/api/runners')).json()).toEqual([])
  })

  it('renames a runner and changes its projects', async () => {
    const w = await world()
    const mine = await createRunner(w.a.id, { name: 'laptop' })
    const changed = await call(w.cookieA, 'PATCH', `/api/runners/${mine.id}`, {
      name: 'tower',
      projects: ['PAY'],
    })
    expect(changed.statusCode).toBe(200)
    expect(changed.json()).toMatchObject({ name: 'tower', projects: ['PAY'] })
    const all = await call(w.cookieA, 'PATCH', `/api/runners/${mine.id}`, { projects: 'all' })
    expect(all.json()).toMatchObject({ name: 'tower', projects: 'all' })
  })

  it('AC14: carries allow_untested, which only its owner changes', async () => {
    const w = await world()
    const added = await call(w.cookieA, 'POST', '/api/runners', {
      name: 'laptop',
      projects: ['PAY'],
      allow_untested: true,
    })
    const id = added.json().runner.id as string
    const shown = async () =>
      ((await call(w.cookieA, 'GET', '/api/runners')).json() as { allow_untested: boolean }[])[0]
        ?.allow_untested
    expect(await shown()).toBe(true)
    const off = await call(w.cookieA, 'PATCH', `/api/runners/${id}`, { allow_untested: false })
    expect(off.json().allow_untested).toBe(false)
    expect(await shown()).toBe(false)
    const other = await call(w.cookieB, 'PATCH', `/api/runners/${id}`, { allow_untested: true })
    expect(other.statusCode).toBe(404)
    expect(await shown()).toBe(false)
  })

  it('makes a runner that does not allow an untested Claude Code by default', async () => {
    const w = await world()
    const added = await call(w.cookieA, 'POST', '/api/runners', { name: 'laptop', projects: 'all' })
    expect(added.json().runner.allow_untested).toBe(false)
  })

  it.each(['PATCH', 'DELETE'] as const)(
    'answers %s of another user’s runner 404',
    async (method) => {
      const w = await world()
      const mine = await createRunner(w.a.id, { name: 'laptop' })
      const response = await call(
        w.cookieB,
        method,
        `/api/runners/${mine.id}`,
        method === 'PATCH' ? { name: 'taken' } : undefined,
      )
      expect(response.statusCode).toBe(404)
      expect(response.json().message).toBe('No such runner')
      const [row] = await rows()
      expect(row).toMatchObject({ name: 'laptop', removed_at: null })
    },
  )

  it.each([
    ['a blank name', { name: '   ', projects: 'all' }, 400],
    ['a 61-character name', { name: 'n'.repeat(61), projects: 'all' }, 400],
    ['a duplicate name', { name: 'LAPTOP', projects: 'all' }, 409],
    ['an empty list', { name: 'tower', projects: [] }, 400],
    ['a project the user is not in', { name: 'tower', projects: ['SHOP'] }, 404],
    ['a project that does not exist', { name: 'tower', projects: ['NOPE'] }, 404],
    ['an unknown field', { name: 'tower', projects: 'all', key: 'x' }, 400],
  ])('refuses %s, adding no row', async (_name, payload, status) => {
    const w = await world()
    await createRunner(w.a.id, { name: 'laptop' })
    const response = await call(w.cookieA, 'POST', '/api/runners', payload)
    expect(response.statusCode).toBe(status)
    // An unknown project's own words, so a project of another's reads the same.
    if (status === 404) expect(response.json().message).toMatch(/^No project (SHOP|NOPE)$/)
    expect(await rows()).toHaveLength(1)
  })

  it('takes the name of a removed runner again, and hides the removed one', async () => {
    const w = await world()
    const mine = await createRunner(w.a.id, { name: 'laptop' })
    expect((await call(w.cookieA, 'DELETE', `/api/runners/${mine.id}`)).statusCode).toBe(204)
    expect((await call(w.cookieA, 'GET', '/api/runners')).json()).toEqual([])
    const again = await call(w.cookieA, 'POST', '/api/runners', {
      name: 'laptop',
      projects: 'all',
    })
    expect(again.statusCode).toBe(201)
    expect((await call(w.cookieA, 'DELETE', `/api/runners/${mine.id}`)).statusCode).toBe(404)
  })
})

describe('a local board (AC4)', () => {
  it.each([
    ['GET', '/api/runners', undefined],
    ['POST', '/api/runners', { name: 'laptop', projects: 'all' }],
    ['PATCH', `/api/runners/${ZERO}`, { name: 'tower' }],
    ['DELETE', `/api/runners/${ZERO}`, undefined],
  ] as const)('answers %s %s 404', async (method, url, payload) => {
    const response = await local.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload }),
    })
    expect(response.statusCode).toBe(404)
    expect(response.json().message).toBe('Route not found')
  })
})

/** Every route the runner authenticates with its key. */
const KEY_ROUTES: [string, object][] = [
  ['/api/runner/claim', { runner_id: 'r1', wait_ms: 0 }],
  ['/api/runner/heartbeat', { runner_id: 'r1', run_ids: [] }],
  ['/api/runner/helps/claim', { runner_id: 'r1', wait_ms: 0 }],
  ['/api/runner/helps/ended', { run_ids: [] }],
  ['/api/runner/helps/heartbeat', { runner_id: 'r1', help_ids: [] }],
  [`/api/runner/helps/${ZERO}/tokens`, {}],
  [`/api/runner/helps/${ZERO}/fail`, { reason: 'x' }],
  [`/api/runner/helps/${ZERO}/release`, { runner_id: 'r1' }],
  ['/api/runner/ideas/claim', { runner_id: 'r1', wait_ms: 0 }],
  ['/api/runner/ideas/ended', { run_ids: [] }],
  ['/api/runner/ideas/heartbeat', { runner_id: 'r1', run_ids: [] }],
  [`/api/runner/ideas/${ZERO}/tokens`, {}],
  [`/api/runner/ideas/${ZERO}/fail`, { reason: 'x' }],
  [`/api/runner/ideas/${ZERO}/release`, { runner_id: 'r1' }],
  [`/api/runner/runs/${ZERO}/tokens`, {}],
]

describe('runner keys on a hosted board (AC5)', () => {
  it.each(KEY_ROUTES)(
    '%s refuses the shared, an unknown and a removed key alike',
    async (url, payload) => {
      const owner = await createUser('a@x.io')
      const removed = await createRunner(owner.id, { removed: true })
      for (const key of [TEST_RUNNER_KEY, 'u'.repeat(43), removed.key]) {
        const response = await hosted.inject({
          method: 'POST',
          url,
          headers: { authorization: `Bearer ${key}` },
          payload,
        })
        expect(response.statusCode).toBe(401)
        expect(response.json()).toEqual({
          error: 'unauthorized',
          message: 'Missing or invalid credential',
          details: { runner_keys: 'registered' },
        })
      }
    },
  )

  it('takes the identity from the registration and records when it was seen', async () => {
    const owner = await createUser('a@x.io')
    const runner = await createRunner(owner.id)
    const seeded = await seedQueuedRun(getTestDb())
    await getTestDb()
      .insertInto('project_members')
      .values({ project_id: seeded.projectId, user_id: owner.id, role: 'owner' })
      .execute()
    await getTestDb()
      .updateTable('runs')
      .set({ started_by: owner.id })
      .where('id', '=', seeded.runId)
      .execute()
    now = new Date('2026-10-11T12:34:56Z')
    const response = await hosted.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: runner.auth,
      payload: { runner_id: 'other', wait_ms: 0 },
    })
    expect(response.json().work.run.id).toBe(seeded.runId)
    const run = await getTestDb()
      .selectFrom('runs')
      .select('runner_id')
      .where('id', '=', seeded.runId)
      .executeTakeFirstOrThrow()
    expect(run.runner_id).toBe(runner.id)
    const [row] = await rows()
    expect(row?.last_seen_at).toEqual(now)
  })
})
