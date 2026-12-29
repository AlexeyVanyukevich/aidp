import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import {
  buildTestApp,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { seedProject } from './fixtures.js'
import { migrations } from '../../src/db/migrations/index.js'
import { decryptSecret } from '../../src/modules/github/secrets.js'

const SECRETS_KEY = Buffer.alloc(32, 7)
const TOKEN = 'sk-ant-oat01-distinctive-token-aaaa'

let local: FastifyInstance
let keyless: FastifyInstance
let hosted: FastifyInstance
beforeAll(async () => {
  local = await buildTestApp({ config: { secretsKey: SECRETS_KEY } })
  keyless = await buildTestApp()
  hosted = await buildTestApp({ config: { authMode: 'hosted', secretsKey: SECRETS_KEY } })
})
beforeEach(resetDb)
afterAll(async () => {
  await local.close()
  await keyless.close()
  await hosted.close()
  await closeTestDb()
})

const post = (app: FastifyInstance, payload: object) =>
  app.inject({ method: 'POST', url: '/api/claude-accounts', payload })

const stored = async (name: string) =>
  getTestDb()
    .selectFrom('claude_accounts')
    .select(['id', 'token_enc'])
    .where('name', '=', name)
    .executeTakeFirstOrThrow()

describe('migration 038 (AC1)', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })
  const migrator = () =>
    new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

  it('gives an existing project the machine, a later one nothing, and restricts deletion', async () => {
    expect((await migrator().migrateTo('037_board_settings')).error).toBeUndefined()
    await sql`insert into projects (key, name, github_repo, base_branch)
      values ('OLD', 'Old', 'o/old', 'main')`.execute(getTestDb())
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    await sql`insert into projects (key, name, github_repo, base_branch)
      values ('NEW', 'New', 'o/new', 'main')`.execute(getTestDb())
    const rows = await sql<{ key: string; claude_signin: string | null; claude_account_id: null }>`
      select key, claude_signin, claude_account_id from projects order by key`.execute(getTestDb())
    expect(rows.rows).toEqual([
      { key: 'NEW', claude_signin: null, claude_account_id: null },
      { key: 'OLD', claude_signin: 'machine', claude_account_id: null },
    ])
    const accounts = await sql`select * from claude_accounts`.execute(getTestDb())
    expect(accounts.rows).toEqual([])

    const { id } = await getTestDb()
      .insertInto('claude_accounts')
      .values({ name: 'W', token_enc: 'x' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await sql`update projects set claude_signin = 'account', claude_account_id = ${id}
      where key = 'NEW'`.execute(getTestDb())
    await expect(
      sql`delete from claude_accounts where id = ${id}`.execute(getTestDb()),
    ).rejects.toThrow(/foreign key/)
  })
})

describe('POST /api/claude-accounts (AC2)', () => {
  it('stores the token encrypted and answers without it', async () => {
    const response = await post(local, { name: ' Work ', token: ` ${TOKEN} ` })
    expect(response.statusCode).toBe(201)
    const body = response.json()
    expect(body).toMatchObject({ name: 'Work', projects: [] })
    expect(response.body).not.toContain(TOKEN)
    const { token_enc } = await stored('Work')
    expect(token_enc).not.toBe(TOKEN)
    expect(decryptSecret(token_enc, SECRETS_KEY)).toBe(TOKEN)
    const list = await local.inject({ method: 'GET', url: '/api/claude-accounts' })
    const projects = await local.inject({ method: 'GET', url: '/api/projects' })
    for (const text of [list.body, projects.body]) {
      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain(token_enc)
    }
  })

  it.each([
    ['a name differing in case', { name: 'work', token: TOKEN }, 'name', 'taken'],
    ['an empty name', { name: '  ', token: TOKEN }, 'name', undefined],
    ['a name of 61 characters', { name: 'x'.repeat(61), token: TOKEN }, 'name', undefined],
    ['a token with a space', { name: 'Two', token: 'a b' }, 'token', undefined],
    ['an empty token', { name: 'Two', token: ' ' }, 'token', undefined],
    ['a token of 1001 characters', { name: 'Two', token: 'a'.repeat(1001) }, 'token', undefined],
  ])('refuses %s', async (_name, payload, field, reason) => {
    expect((await post(local, { name: 'Work', token: TOKEN })).statusCode).toBe(201)
    const response = await post(local, payload)
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field, ...(reason === undefined ? {} : { reason }) },
    })
    expect(response.body).not.toContain(TOKEN)
  })

  it('refuses an unknown field', async () => {
    expect((await post(local, { name: 'A', token: TOKEN, extra: 1 })).statusCode).toBe(400)
  })

  it('answers 409 no_secrets_key when SECRETS_KEY is unset', async () => {
    const response = await post(keyless, { name: 'Work', token: TOKEN })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: 'conflict',
      details: { reason: 'no_secrets_key' },
    })
    expect(response.body).not.toContain(TOKEN)
  })
})

describe('removing and replacing (AC3)', () => {
  it('refuses to remove an account a project uses, and removes an unused one', async () => {
    const used = (await post(local, { name: 'Used', token: TOKEN })).json()
    const free = (await post(local, { name: 'Free', token: TOKEN })).json()
    const project = await seedProject(getTestDb(), { key: 'PAY' })
    await local.inject({
      method: 'PATCH',
      url: '/api/projects/PAY',
      payload: { claude_signin: 'account', claude_account_id: used.id },
    })
    expect(project.key).toBe('PAY')
    const refused = await local.inject({ method: 'DELETE', url: `/api/claude-accounts/${used.id}` })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({
      error: 'conflict',
      details: { reason: 'in_use', projects: ['PAY'] },
    })
    expect(
      (await local.inject({ method: 'GET', url: '/api/claude-accounts' })).json(),
    ).toHaveLength(2)
    expect(
      (await local.inject({ method: 'DELETE', url: `/api/claude-accounts/${free.id}` })).statusCode,
    ).toBe(204)
  })

  it('replaces the token, and answers 404 for an unknown id', async () => {
    const added = (await post(local, { name: 'Work', token: TOKEN })).json()
    const before = (await stored('Work')).token_enc
    const put = await local.inject({
      method: 'PUT',
      url: `/api/claude-accounts/${added.id}/token`,
      payload: { token: 'new-token-value' },
    })
    expect(put.statusCode).toBe(204)
    const after = (await stored('Work')).token_enc
    expect(after).not.toBe(before)
    expect(decryptSecret(after, SECRETS_KEY)).toBe('new-token-value')
    const unknown = '00000000-0000-4000-8000-000000000000'
    expect(
      (
        await local.inject({
          method: 'PUT',
          url: `/api/claude-accounts/${unknown}/token`,
          payload: { token: 'x' },
        })
      ).statusCode,
    ).toBe(404)
    expect(
      (await local.inject({ method: 'DELETE', url: `/api/claude-accounts/${unknown}` })).statusCode,
    ).toBe(404)
  })
})

describe('a hosted board (AC4)', () => {
  it('serves no accounts, takes no sign-in field and says machine', async () => {
    const member = await createUser('member@x.io')
    await createProject('PAY', member.id)
    const headers = { cookie: await signIn(hosted, member.email) }
    const send = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
      hosted.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) })
    expect((await send('GET', '/api/claude-accounts')).statusCode).toBe(404)
    expect(
      (await send('POST', '/api/claude-accounts', { name: 'A', token: TOKEN })).statusCode,
    ).toBe(404)
    const patch = await send('PATCH', '/api/projects/PAY', { claude_signin: 'machine' })
    expect(patch.statusCode).toBe(400)
    expect(patch.json()).toMatchObject({ details: { field: 'claude_signin' } })
    const list = await send('GET', '/api/projects')
    expect(list.json()).toEqual([expect.objectContaining({ claude_signin: 'machine' })])
  })
})
