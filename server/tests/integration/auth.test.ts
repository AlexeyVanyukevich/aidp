import { createHash } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  builtinUserId,
  buildTestApp,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
  TEST_PASSWORD,
  createRunner,
} from './helpers.js'
import { setProjectPath } from './fixtures.js'
import type { RepoKeeper } from '../../src/modules/projects/repo-keeper.js'
import { addUser } from '../../src/modules/auth/users.service.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const hosted = { config: { authMode: 'hosted' as const } }
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('local mode (AC3, AC4)', () => {
  it('lists a project with no membership row and has no sign-in', async () => {
    const app = await buildTestApp()
    const pay = await getTestDb()
      .insertInto('projects')
      .values({ key: 'PAY', name: 'P', github_repo: 'a/p', base_branch: 'main' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await setProjectPath(getTestDb(), pay.id, '/r/p')
    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(list.statusCode).toBe(200)
    expect(list.json().map((p: { key: string }) => p.key)).toEqual(['PAY'])
    const signInResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: 'a@x.io', password: TEST_PASSWORD },
    })
    expect(signInResponse.statusCode).toBe(404)
    expect(signInResponse.json().error).toBe('not_found')
    const me = await app.inject({ method: 'GET', url: '/api/auth/me' })
    expect(me.json().mode).toBe('local')
    expect(me.json().user.is_builtin).toBe(true)
    await app.close()
  })
})

describe('hosted sign-in', () => {
  it('sets a hardened cookie holding only the hash of its token (AC6)', async () => {
    const app = await buildTestApp(hosted)
    const user = await createUser('a@x.io')
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: 'A@X.io', password: user.password },
    })
    expect(response.statusCode).toBe(200)
    const cookie = String(response.headers['set-cookie'])
    expect(cookie).toMatch(/^board_session=/)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Path=/')
    const token = /^board_session=([^;]+)/.exec(cookie)![1]!
    const rows = await getTestDb().selectFrom('sessions').selectAll().execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.token_hash).toBe(sha(token))
    expect(JSON.stringify(rows)).not.toContain(token)
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `board_session=${token}` },
    })
    expect(me.statusCode).toBe(200)
    expect(me.json().user.email).toBe('a@x.io')
    await app.close()
  })

  it('answers every failure identically (AC7)', async () => {
    const app = await buildTestApp(hosted)
    await createUser('a@x.io')
    const send = (email: string, password: string) =>
      app.inject({ method: 'POST', url: '/api/auth/sign-in', payload: { email, password } })
    const results = await Promise.all([
      send('nobody@x.io', TEST_PASSWORD),
      send('a@x.io', 'wrong password!!'),
      send('', TEST_PASSWORD),
    ])
    for (const result of results) {
      expect(result.statusCode).toBe(401)
      expect(result.json()).toEqual(results[0]!.json())
    }
    // The built-in user has no email to sign in with; the empty email is its closest attempt.
    expect(results[0]!.json().error).toBe('unauthorized')
    await app.close()
  })

  it('refuses unknown fields', async () => {
    const app = await buildTestApp(hosted)
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: 'a@x.io', password: 'x', extra: 1 },
    })
    expect(response.statusCode).toBe(400)
    await app.close()
  })

  it('ends a session on sign-out and after 14 days (AC8)', async () => {
    let now = new Date('2026-01-01T00:00:00Z')
    const app = await buildTestApp({ ...hosted, clock: () => now })
    await createUser('a@x.io')
    const cookie = await signIn(app, 'a@x.io')
    const get = () => app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } })
    expect((await get()).statusCode).toBe(200)
    const out = await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { cookie } })
    expect(out.statusCode).toBe(204)
    expect(String(out.headers['set-cookie'])).toContain('board_session=;')
    expect((await get()).statusCode).toBe(401)

    const again = await signIn(app, 'a@x.io')
    now = new Date(now.getTime() + 14 * 86_400_000 - 1000)
    expect(
      (await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: again } }))
        .statusCode,
    ).toBe(200)
    now = new Date(now.getTime() + 2000)
    expect(
      (await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: again } }))
        .statusCode,
    ).toBe(401)
    await app.close()
  })

  it('restricts a one-time password to changing it (AC9)', async () => {
    const app = await buildTestApp(hosted)
    const added = await addUser(getTestDb(), 'new@x.io')
    const cookie = await signIn(app, 'new@x.io', added.password)
    const other = await signIn(app, 'new@x.io', added.password)
    const none = await app.inject({ method: 'GET', url: '/api/projects' })
    const restricted = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie },
    })
    expect(restricted.statusCode).toBe(401)
    expect(restricted.json()).toEqual(none.json())
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
    expect(me.json().user.must_change_password).toBe(true)

    const short = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie },
      payload: { current: added.password, next: 'short' },
    })
    expect(short.statusCode).toBe(400)
    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie },
      payload: { current: added.password, next: 'a brand new password' },
    })
    expect(changed.statusCode).toBe(204)
    expect(
      (await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } })).statusCode,
    ).toBe(200)
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: other } }))
        .statusCode,
    ).toBe(401)
    const old = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: 'new@x.io', password: added.password },
    })
    expect(old.statusCode).toBe(401)
    await app.close()
  })

  it('needs a session except for health, sign-in, the runner and /mcp (AC10)', async () => {
    const app = await buildTestApp(hosted)
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200)
    const { auth } = await createRunner((await createUser('r@x.io')).id)
    const claim = (url: string) =>
      app.inject({
        method: 'POST',
        url,
        headers: auth,
        payload: { runner_id: 'r1' },
      })
    const hostedClaim = await claim('/api/runner/claim')
    expect(hostedClaim.statusCode).not.toBe(401)
    const mcp = await app.inject({ method: 'POST', url: '/mcp', payload: {} })
    // No run token: /mcp answers with its own check, not the session's.
    expect(mcp.statusCode).toBe(401)
    expect(mcp.json().message).toBe('Missing or invalid credential')
    await app.close()
  })
})

const fakeInspector = {
  async inspect(path: string) {
    return { isGitRepo: true, remotes: [`git@github.com:acme/${path.split('/').pop()}.git`] }
  },
  async commandExists() {
    return 'yes' as const
  },
}
const newProject = (key: string) => ({
  key,
  name: key,
  repo_path: `/repos/${key.toLowerCase()}`,
  github_repo: `acme/${key.toLowerCase()}`,
  base_branch: 'main',
})

const fakeKeeper: RepoKeeper = {
  folder: (key) => `/kept/${key}`,
  ensure: async (key) => `/kept/${key}`,
  inBase: async (path, _base, check) => check(path),
}
const keptProject = (key: string) => ({
  key,
  name: key,
  github_repo: `acme/${key.toLowerCase()}`,
  base_branch: 'main',
})

describe('project creation records the owner', () => {
  it('gives the built-in user an owner row in local mode (AC4)', async () => {
    const app = await buildTestApp({ repoInspector: fakeInspector })
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: newProject('AAA'),
    })
    expect(response.statusCode).toBe(201)
    const rows = await getTestDb()
      .selectFrom('project_members')
      .select(['user_id', 'role'])
      .execute()
    expect(rows).toEqual([{ user_id: await builtinUserId(), role: 'owner' }])
    await app.close()
  })

  it('gives the signer the only owner row and hides it from others (AC13)', async () => {
    const app = await buildTestApp({ ...hosted, repoKeeper: fakeKeeper })
    const a = await createUser('a@x.io')
    const b = await createUser('b@x.io')
    const cookieA = await signIn(app, 'a@x.io')
    const cookieB = await signIn(app, 'b@x.io')
    const made = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: cookieA },
      payload: keptProject('AAA'),
    })
    expect(made.statusCode).toBe(201)
    const rows = await getTestDb()
      .selectFrom('project_members')
      .select(['user_id', 'role'])
      .execute()
    expect(rows).toEqual([{ user_id: a.id, role: 'owner' }])
    const list = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: cookieB },
    })
    expect(list.json()).toEqual([])
    expect(b.id).toBeTruthy()
    await app.close()
  })
})
