import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  closeTestDb,
  createProject,
  createRunner,
  createUser,
  getTestDb,
  resetDb,
  TEST_RUNNER_KEY,
} from './helpers.js'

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

const ask = (app: FastifyInstance, headers: Record<string, string>) =>
  app.inject({ method: 'GET', url: '/api/runner/settings', headers })

describe('GET /api/runner/settings (AC6)', () => {
  it('answers a local runner the board-wide switch, the ceiling and the stored key', async () => {
    await getTestDb()
      .updateTable('board_settings')
      .set({ claude_allow_untested: true, context_ceiling_tokens: 90000 })
      .execute()
    const response = await ask(local, { authorization: `Bearer ${TEST_RUNNER_KEY}` })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      context_ceiling_tokens: 90000,
      board_project_key: 'AIDP',
      allow_untested: true,
      claude_accounts: true,
    })
  })

  it('answers each hosted runner its own flag, and the key only to a member’s runner', async () => {
    const member = await createUser('member@x.io')
    const outsider = await createUser('outsider@x.io')
    await createProject('AIDP', member.id)
    const allowed = await createRunner(member.id, { name: 'allowed' })
    const refused = await createRunner(member.id, { name: 'refused' })
    const strange = await createRunner(outsider.id, { name: 'strange' })
    await getTestDb()
      .updateTable('runners')
      .set({ allow_untested: true })
      .where('id', '=', allowed.id)
      .execute()
    expect((await ask(hosted, allowed.auth)).json()).toMatchObject({
      claude_accounts: false,
      allow_untested: true,
      board_project_key: 'AIDP',
    })
    expect((await ask(hosted, refused.auth)).json()).toMatchObject({ allow_untested: false })
    expect((await ask(hosted, strange.auth)).json()).toMatchObject({
      allow_untested: false,
      board_project_key: null,
    })
  })

  it.each([
    { name: 'no key', headers: {} },
    { name: 'a wrong key', headers: { authorization: `Bearer ${'x'.repeat(40)}` } },
  ])('answers 401 with $name', async ({ headers }) => {
    expect((await ask(local, headers)).statusCode).toBe(401)
    expect((await ask(hosted, headers)).statusCode).toBe(401)
  })
})
