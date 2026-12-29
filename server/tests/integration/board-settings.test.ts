import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createProject,
  createRunner,
  createUser,
  getTestDb,
  resetDb,
  signIn,
  builtinUserId,
} from './helpers.js'
import { seedProject } from './fixtures.js'

let local: FastifyInstance
let hosted: FastifyInstance
beforeAll(async () => {
  local = await buildTestApp()
  hosted = await buildTestApp({ config: { authMode: 'hosted' } })
})
beforeEach(resetDb)
afterAll(async () => {
  await local.close()
  await hosted.close()
  await closeTestDb()
})

const get = (app: FastifyInstance, cookie?: string) =>
  app.inject({ method: 'GET', url: '/api/settings', ...(cookie ? { headers: { cookie } } : {}) })
const patch = (app: FastifyInstance, payload: unknown, cookie?: string) =>
  app.inject({
    method: 'PATCH',
    url: '/api/settings',
    payload: payload as object,
    ...(cookie ? { headers: { cookie } } : {}),
  })

describe('the board settings row (AC1)', () => {
  it('holds the defaults, and a project and a runner start with theirs', async () => {
    const rows = await getTestDb().selectFrom('board_settings').selectAll().execute()
    expect(rows).toEqual([
      {
        id: true,
        resume_at_reset: false,
        context_ceiling_tokens: 150000,
        board_project_key: 'AIDP',
        claude_allow_untested: false,
      },
    ])
    const owner = await builtinUserId()
    await createProject('PAY', owner)
    const runner = await createRunner(owner)
    const project = await getTestDb()
      .selectFrom('projects')
      .select('test_timeout_seconds')
      .executeTakeFirstOrThrow()
    const row = await getTestDb()
      .selectFrom('runners')
      .select('allow_untested')
      .where('id', '=', runner.id)
      .executeTakeFirstOrThrow()
    expect(project.test_timeout_seconds).toBe(1800)
    expect(row.allow_untested).toBe(false)
  })
})

describe('GET and PATCH /api/settings on a local board (AC2)', () => {
  it('saves the values given and answers them', async () => {
    const saved = await patch(local, { context_ceiling_tokens: 90000, resume_at_reset: true })
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toMatchObject({ context_ceiling_tokens: 90000, resume_at_reset: true })
    expect((await get(local)).json()).toEqual({
      resume_at_reset: true,
      context_ceiling_tokens: 90000,
      claude_allow_untested: false,
      board_project_key: 'AIDP',
      board_project_set: true,
    })
  })

  it('chooses an existing project, or none', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    expect((await patch(local, { board_project_key: 'PAY' })).json()).toMatchObject({
      board_project_key: 'PAY',
    })
    expect((await patch(local, { board_project_key: null })).json()).toMatchObject({
      board_project_key: null,
      board_project_set: false,
    })
  })

  it.each([
    { name: 'no tokens', body: { context_ceiling_tokens: 0 } },
    { name: 'a fraction of a token', body: { context_ceiling_tokens: 1.5 } },
    { name: 'an unknown project key', body: { board_project_key: 'NOPE' } },
    { name: 'an empty body', body: {} },
    { name: 'an unknown field', body: { other: 1 } },
  ])('refuses $name and changes nothing', async ({ body }) => {
    const before = (await get(local)).json()
    const response = await patch(local, body)
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
    expect((await get(local)).json()).toEqual(before)
  })
})

describe('on a hosted board (AC3)', () => {
  it('refuses PATCH, shows the key to a member only, and wants a session', async () => {
    const member = await createUser('member@x.io')
    const outsider = await createUser('outsider@x.io')
    const id = await createProject('AIDP', member.id)
    await createProject('OTHER', outsider.id)
    const memberCookie = await signIn(hosted, member.email)
    const outsiderCookie = await signIn(hosted, outsider.email)

    const refused = await patch(hosted, { resume_at_reset: true }, memberCookie)
    expect(refused.statusCode).toBe(404)
    expect(refused.json().error).toBe('not_found')

    expect((await get(hosted, memberCookie)).json()).toMatchObject({
      board_project_key: 'AIDP',
      board_project_set: true,
    })
    const other = await get(hosted, outsiderCookie)
    expect(other.statusCode).toBe(200)
    expect(other.json()).toMatchObject({ board_project_key: null, board_project_set: true })
    expect((await get(hosted)).statusCode).toBe(401)
    await addMember(id, outsider.id)
    expect((await get(hosted, outsiderCookie)).json().board_project_key).toBe('AIDP')
  })
})
