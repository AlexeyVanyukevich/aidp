import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { decryptSecret } from '../../src/modules/github/secrets.js'
import {
  addMember,
  buildTestApp,
  builtinUserId,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'

const db = getTestDb
const TOKEN = 'ghp_route_secret_value'
const SECRETS_KEY = Buffer.alloc(32, 5)
const URL = '/api/projects/PAY/github-token'

/** What the fake GitHub does with the next read of a repository: a status, or no answer. */
let answer: number | 'unreachable' = 200
const asked: { url: string; authorization: string | null }[] = []
const logged: string[] = []
const bodies: string[] = []

async function appWith(
  config: { authMode?: 'local' | 'hosted'; secretsKey?: Buffer },
  capture = true,
): Promise<FastifyInstance> {
  const app = await buildTestApp({
    config,
    githubFetch: async (url, init) => {
      asked.push({ url, authorization: new Headers(init.headers).get('authorization') })
      if (answer === 'unreachable') throw new TypeError(`fetch failed for ${TOKEN}`)
      return new Response(JSON.stringify({ message: `Bad credentials ${TOKEN}` }), {
        status: answer,
      })
    },
  })
  if (capture)
    vi.spyOn(app.log, 'warn').mockImplementation((...args: unknown[]) => {
      logged.push(JSON.stringify(args))
    })
  return app
}

const stored = async () =>
  (
    await db()
      .selectFrom('projects')
      .select('github_token_enc')
      .where('key', '=', 'PAY')
      .executeTakeFirstOrThrow()
  ).github_token_enc

let projectId: string

beforeEach(async () => {
  await resetDb()
  projectId = await createProject('PAY', await builtinUserId())
  answer = 200
  asked.length = 0
  logged.length = 0
  bodies.length = 0
})
afterEach(() => {
  expect(bodies.join() + logged.join()).not.toContain('route_secret')
})
afterAll(closeTestDb)

describe('the GitHub token routes, in local mode', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await appWith({ secretsKey: SECRETS_KEY })
  })
  afterAll(() => app.close())

  async function send(method: 'PUT' | 'DELETE' | 'GET', url: string, payload?: object) {
    const response = await app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload }),
    })
    bodies.push(response.body)
    return response
  }
  const hasToken = async () => (await send('GET', '/api/projects')).json()[0].has_github_token

  it('saves a token GitHub accepts, encrypted, and says only that there is one', async () => {
    expect(await hasToken()).toBe(false)
    const response = await send('PUT', URL, { token: `  ${TOKEN}\n` })
    expect(response.statusCode).toBe(204)
    expect(asked).toEqual([
      { url: 'http://github.invalid/repos/acme/pay', authorization: `Bearer ${TOKEN}` },
    ])
    expect(await hasToken()).toBe(true)
    const value = (await stored()) ?? ''
    expect(value).not.toContain(TOKEN)
    expect(decryptSecret(value, SECRETS_KEY)).toBe(TOKEN)
  })

  it.each([401, 403, 404])('refuses a token GitHub answers %i for', async (status) => {
    answer = status
    const response = await send('PUT', URL, { token: TOKEN })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { reason: 'token_refused' },
    })
    expect(await stored()).toBeNull()
  })

  it.each(['unreachable', 500, 503] as const)('stores nothing when GitHub is %s', async (how) => {
    answer = how
    const response = await send('PUT', URL, { token: TOKEN })
    expect(response.statusCode).toBe(502)
    expect(response.json()).toMatchObject({
      error: 'gh_failed',
      details: { command: 'repo view' },
    })
    expect(logged.join()).toContain('repo view')
    expect(await stored()).toBeNull()
  })

  it.each([
    ['blank', { token: '   ' }],
    ['too long', { token: 'a'.repeat(256) }],
    ['missing', {}],
    ['with an unknown field', { token: 'ghp_x', other: 1 }],
  ])('rejects a body that is %s before asking GitHub', async (_, payload) => {
    const response = await send('PUT', URL, payload)
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
    expect(asked).toEqual([])
    expect(await stored()).toBeNull()
  })

  it('removes a saved token', async () => {
    await send('PUT', URL, { token: TOKEN })
    expect((await send('DELETE', URL)).statusCode).toBe(204)
    expect(await stored()).toBeNull()
    expect(await hasToken()).toBe(false)
  })

  it('answers 404 for a project there is none of', async () => {
    expect((await send('DELETE', '/api/projects/NOPE/github-token')).statusCode).toBe(404)
  })
})

describe('the GitHub token routes without SECRETS_KEY', () => {
  it('refuses to save, asking GitHub nothing', async () => {
    const app = await appWith({})
    const response = await app.inject({ method: 'PUT', url: URL, payload: { token: TOKEN } })
    bodies.push(response.body)
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: 'conflict',
      details: { reason: 'no_secrets_key' },
    })
    expect(asked).toEqual([])
    expect(await stored()).toBeNull()
    await app.close()
  })
})

describe('the GitHub token routes, in hosted mode', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await appWith({ authMode: 'hosted', secretsKey: SECRETS_KEY })
  })
  afterAll(() => app.close())

  /** A signed-in user with that standing in PAY. */
  async function as(standing: 'owner' | 'member' | 'stranger') {
    const user = await createUser(`${standing}@example.test`)
    if (standing === 'member') await addMember(projectId, user.id)
    if (standing === 'owner')
      await db()
        .updateTable('project_members')
        .set({ user_id: user.id })
        .where('project_id', '=', projectId)
        .execute()
    const cookie = await signIn(app, user.email)
    return async (method: 'PUT' | 'DELETE', payload?: object) => {
      const response = await app.inject({
        method,
        url: URL,
        headers: { cookie },
        ...(payload === undefined ? {} : { payload }),
      })
      bodies.push(response.body)
      return response
    }
  }

  it.each([
    ['owner', 204, 204],
    ['member', 403, 403],
    ['stranger', 404, 404],
  ] as const)('the %s gets %i on PUT and %i on DELETE', async (standing, put, remove) => {
    const send = await as(standing)
    expect((await send('PUT', { token: TOKEN })).statusCode).toBe(put)
    expect(await stored()).toEqual(put === 204 ? expect.any(String) : null)
    expect((await send('DELETE')).statusCode).toBe(remove)
  })
})
