import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { seedProject } from './fixtures.js'
import { encryptSecret } from '../../src/modules/github/secrets.js'
import { effectOf } from '../../src/modules/runner/event-effects.js'
import type { RunnerEvent } from '../../src/modules/runner/runner.schemas.js'

const KEY = Buffer.alloc(32, 7)
const TOKEN = 'sk-ant-oat01-signin-token'

let local: FastifyInstance
let hosted: FastifyInstance
beforeAll(async () => {
  local = await buildTestApp({ config: { secretsKey: KEY } })
  hosted = await buildTestApp({ config: { authMode: 'hosted' } })
})
beforeEach(resetDb)
afterAll(async () => {
  await local.close()
  await hosted.close()
  await closeTestDb()
})

const ask = (app: FastifyInstance, project: string, authorization?: string) =>
  app.inject({
    method: 'POST',
    url: '/api/runner/claude-sign-in',
    payload: { project },
    ...(authorization === undefined ? {} : { headers: { authorization } }),
  })
const RUNNER = `Bearer ${TEST_RUNNER_KEY}`

async function account(name: string, key: Buffer): Promise<string> {
  const row = await getTestDb()
    .insertInto('claude_accounts')
    .values({ name, token_enc: encryptSecret(TOKEN, key) })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

describe('POST /api/runner/claude-sign-in (AC6)', () => {
  it('answers each approach, never cached', async () => {
    const db = getTestDb()
    await seedProject(db, { key: 'MAC' })
    await seedProject(db, { key: 'NON' })
    await seedProject(db, { key: 'ACC' })
    await seedProject(db, { key: 'BAD' })
    const good = await account('Work', KEY)
    const bad = await account('Old', Buffer.alloc(32, 9))
    await db
      .updateTable('projects')
      .set({ claude_signin: 'machine' })
      .where('key', '=', 'MAC')
      .execute()
    await db
      .updateTable('projects')
      .set({ claude_signin: 'account', claude_account_id: good })
      .where('key', '=', 'ACC')
      .execute()
    await db
      .updateTable('projects')
      .set({ claude_signin: 'account', claude_account_id: bad })
      .where('key', '=', 'BAD')
      .execute()
    const answers = await Promise.all(
      ['MAC', 'NON', 'ACC', 'BAD'].map(async (key) => ask(local, key, RUNNER)),
    )
    for (const response of answers) {
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('no-store')
    }
    expect(answers.map((response) => response.json())).toEqual([
      { approach: 'machine' },
      { approach: 'unset' },
      { approach: 'account', account: 'Work', token: TOKEN },
      { approach: 'unavailable', account: 'Old', reason: 'undecryptable' },
    ])
  })

  it('refuses a missing or wrong key, and an unknown project is 404', async () => {
    await seedProject(getTestDb(), { key: 'MAC' })
    expect((await ask(local, 'MAC')).statusCode).toBe(401)
    expect((await ask(local, 'MAC', `Bearer ${'x'.repeat(40)}`)).statusCode).toBe(401)
    expect((await ask(local, 'NOPE', RUNNER)).statusCode).toBe(404)
  })

  it('answers 404 on a hosted board', async () => {
    expect((await ask(hosted, 'MAC', RUNNER)).statusCode).toBe(404)
  })

  it('answers claude_accounts in the runner settings', async () => {
    const get = (app: FastifyInstance) =>
      app.inject({ method: 'GET', url: '/api/runner/settings', headers: { authorization: RUNNER } })
    expect((await get(local)).json()).toMatchObject({ claude_accounts: true })
  })
})

describe('a refused block with an account (AC14)', () => {
  const event = (payload: Record<string, unknown>): RunnerEvent => ({
    id: '00000000-0000-4000-8000-000000000001',
    run_id: '00000000-0000-4000-8000-000000000002',
    phase_id: '00000000-0000-4000-8000-000000000003',
    ts: '2026-10-11T10:00:00.000Z',
    type: 'error',
    agent: 'builder',
    model: 'm',
    tool: null,
    target: null,
    status: null,
    duration_ms: null,
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    payload,
  })
  const base = { blocks: true, cause: 'refused', stage: 'build', refusal: 'sign_in', message: 'm' }

  it('keeps the account name', () => {
    expect(effectOf(event({ ...base, account: 'Work' }))).toMatchObject({
      kind: 'block',
      block: { cause: 'refused', refusal: 'sign_in', account: 'Work' },
    })
  })

  it('has no account for the machine', () => {
    const effect = effectOf(event(base))
    expect(effect).toMatchObject({ kind: 'block' })
    expect(effect && 'block' in effect && 'account' in effect.block).toBe(false)
  })
})
