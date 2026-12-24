import { createHash } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
  TEST_PASSWORD,
} from './helpers.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const NOW = new Date('2026-03-01T12:00:00.000Z')
const DAY = 86_400_000
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

let now = NOW
const clock = () => now
beforeEach(() => {
  now = NOW
})
const hostedApp = () => buildTestApp({ config: { authMode: 'hosted' as const }, clock })

interface World {
  app: FastifyInstance
  projectId: string
  owner: { cookie: string; id: string }
  member: { cookie: string; id: string }
  outsider: { cookie: string }
}

async function world(): Promise<World> {
  const app = await hostedApp()
  const owner = await createUser('owner@example.com')
  const member = await createUser('member@example.com')
  const outsider = await createUser('outsider@example.com')
  const projectId = await createProject('INV', owner.id)
  await addMember(projectId, member.id)
  return {
    app,
    projectId,
    owner: { cookie: await signIn(app, owner.email), id: owner.id },
    member: { cookie: await signIn(app, member.email), id: member.id },
    outsider: { cookie: await signIn(app, outsider.email) },
  }
}

const invite = (w: World, email: string, cookie = w.owner.cookie, key = 'INV') =>
  w.app.inject({
    method: 'POST',
    url: `/api/projects/${key}/invitations`,
    headers: { cookie },
    payload: { email },
  })

const accept = (
  app: FastifyInstance,
  token: string,
  password = 'a-long-enough-password',
  ip?: string,
) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/invitation/accept',
    payload: { token, password },
    ...(ip === undefined ? {} : { remoteAddress: ip }),
  })

const rows = () => getTestDb().selectFrom('invitations').selectAll().execute()

describe('creating an invitation', () => {
  it('answers 201 with a token whose hash alone is stored (AC1)', async () => {
    const w = await world()
    const response = await invite(w, 'new@example.com')
    expect(response.statusCode).toBe(201)
    const body = response.json()
    expect(body.email).toBe('new@example.com')
    expect(typeof body.token).toBe('string')
    expect(body.expires_at).toBe(new Date(NOW.getTime() + 7 * DAY).toISOString())
    const stored = await rows()
    expect(stored).toHaveLength(1)
    expect(stored[0]!.token_hash).toBe(sha(body.token))
    expect(JSON.stringify(stored[0])).not.toContain(body.token)
  })

  it('replaces an earlier invitation of the same email in any case (AC2)', async () => {
    const w = await world()
    const first = (await invite(w, 'new@example.com')).json()
    const second = (await invite(w, 'New@Example.com')).json()
    expect(await rows()).toHaveLength(1)
    expect((await accept(w.app, first.token)).statusCode).toBe(401)
    expect((await accept(w.app, second.token)).statusCode).toBe(200)
  })

  const refusals: {
    name: string
    who: 'member' | 'outsider' | 'owner'
    key?: string
    email: string
    status: number
    error: string
  }[] = [
    {
      name: 'a plain member',
      who: 'member',
      email: 'n@example.com',
      status: 403,
      error: 'forbidden',
    },
    {
      name: 'a non-member',
      who: 'outsider',
      email: 'n@example.com',
      status: 404,
      error: 'not_found',
    },
    {
      name: 'an unknown project',
      who: 'owner',
      key: 'NOPE',
      email: 'n@example.com',
      status: 404,
      error: 'not_found',
    },
    {
      name: 'a malformed email',
      who: 'owner',
      email: 'not-an-email',
      status: 400,
      error: 'validation_error',
    },
    {
      name: 'an email with an account in the project',
      who: 'owner',
      email: 'Member@example.com',
      status: 409,
      error: 'conflict',
    },
    {
      name: 'an email with an account elsewhere',
      who: 'owner',
      email: 'outsider@example.com',
      status: 409,
      error: 'conflict',
    },
  ]
  it.each(refusals)('refuses $name and writes nothing (AC3)', async (row) => {
    const w = await world()
    const response = await invite(w, row.email, w[row.who].cookie, row.key)
    expect(response.statusCode).toBe(row.status)
    expect(response.json().error).toBe(row.error)
    expect(await rows()).toHaveLength(0)
  })

  it('says to add an existing account as a member (AC3)', async () => {
    const w = await world()
    const response = await invite(w, 'member@example.com')
    expect(response.json().message).toMatch(/member/i)
  })
})

describe('listing and revoking (AC4)', () => {
  it('lists without secrets, refuses members, and revokes only on its own project', async () => {
    const w = await world()
    const a = (await invite(w, 'a@example.com')).json()
    await invite(w, 'b@example.com')
    const list = await w.app.inject({
      method: 'GET',
      url: '/api/projects/INV/invitations',
      headers: { cookie: w.owner.cookie },
    })
    expect(list.statusCode).toBe(200)
    const items = list.json() as Record<string, unknown>[]
    expect(items.map((i) => i.email).sort()).toEqual(['a@example.com', 'b@example.com'])
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['email', 'expires_at', 'id'])
    }

    const asMember = await w.app.inject({
      method: 'GET',
      url: '/api/projects/INV/invitations',
      headers: { cookie: w.member.cookie },
    })
    expect(asMember.statusCode).toBe(403)
    const deleteAsMember = await w.app.inject({
      method: 'DELETE',
      url: `/api/projects/INV/invitations/${a.id}`,
      headers: { cookie: w.member.cookie },
    })
    expect(deleteAsMember.statusCode).toBe(403)

    const otherOwner = await createUser('other@example.com')
    await createProject('OTH', otherOwner.id)
    const otherCookie = await signIn(w.app, otherOwner.email)
    const crossProject = await w.app.inject({
      method: 'DELETE',
      url: `/api/projects/OTH/invitations/${a.id}`,
      headers: { cookie: otherCookie },
    })
    expect(crossProject.statusCode).toBe(404)
    expect(await rows()).toHaveLength(2)

    const removed = await w.app.inject({
      method: 'DELETE',
      url: `/api/projects/INV/invitations/${a.id}`,
      headers: { cookie: w.owner.cookie },
    })
    expect(removed.statusCode).toBe(204)
    expect((await rows()).map((r) => r.email)).toEqual(['b@example.com'])
    expect((await accept(w.app, a.token)).statusCode).toBe(401)
  })

  it('does not list an expired invitation', async () => {
    const w = await world()
    await invite(w, 'a@example.com')
    now = new Date(NOW.getTime() + 8 * DAY)
    const list = await w.app.inject({
      method: 'GET',
      url: '/api/projects/INV/invitations',
      headers: { cookie: w.owner.cookie },
    })
    expect(list.json()).toEqual([])
  })
})

describe('accepting an invitation', () => {
  it('makes the account, the membership and a session (AC5)', async () => {
    const w = await world()
    const { token } = (await invite(w, 'new@example.com')).json()
    const response = await accept(w.app, token)
    expect(response.statusCode).toBe(200)
    expect(response.json().mode).toBe('hosted')
    expect(response.json().user.email).toBe('new@example.com')
    const cookie = String(response.headers['set-cookie'])
    expect(cookie).toContain('board_session=')
    const user = await getTestDb()
      .selectFrom('users')
      .selectAll()
      .where('email', '=', 'new@example.com')
      .executeTakeFirstOrThrow()
    expect(user.must_change_password).toBe(false)
    const memberships = await getTestDb()
      .selectFrom('project_members')
      .select(['project_id', 'role'])
      .where('user_id', '=', user.id)
      .execute()
    expect(memberships).toEqual([{ project_id: w.projectId, role: 'member' }])
    expect(await rows()).toHaveLength(0)
    const me = await w.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookie.split(';')[0]! },
    })
    expect(me.statusCode).toBe(200)
    await signIn(w.app, 'new@example.com', 'a-long-enough-password')
  })

  it('refuses a short password and leaves the invitation usable (AC6)', async () => {
    const w = await world()
    const { token } = (await invite(w, 'new@example.com')).json()
    const short = await accept(w.app, token, 'x'.repeat(11))
    expect(short.statusCode).toBe(400)
    expect(short.json().error).toBe('validation_error')
    expect(
      await getTestDb()
        .selectFrom('users')
        .select('id')
        .where('email', '=', 'new@example.com')
        .execute(),
    ).toHaveLength(0)
    expect((await accept(w.app, token)).statusCode).toBe(200)
  })

  it('answers every failure alike (AC7)', async () => {
    const w = await world()
    const cases: { name: string; token: () => Promise<string> }[] = [
      { name: 'unknown', token: async () => 'no-such-token' },
      {
        name: 'expired',
        token: async () => {
          const { token } = (await invite(w, 'e@example.com')).json()
          now = new Date(NOW.getTime() + 7 * DAY + 1)
          return token
        },
      },
      {
        name: 'used',
        token: async () => {
          const { token } = (await invite(w, 'u@example.com')).json()
          await accept(w.app, token)
          return token
        },
      },
      {
        name: 'revoked',
        token: async () => {
          const { token, id } = (await invite(w, 'r@example.com')).json()
          await w.app.inject({
            method: 'DELETE',
            url: `/api/projects/INV/invitations/${id}`,
            headers: { cookie: w.owner.cookie },
          })
          return token
        },
      },
      {
        name: 'email gained an account',
        token: async () => {
          const { token } = (await invite(w, 'g@example.com')).json()
          await createUser('g@example.com')
          return token
        },
      },
    ]
    const bodies: string[] = []
    for (const row of cases) {
      now = NOW
      const response = await accept(
        w.app,
        await row.token(),
        'a-long-enough-password',
        `10.0.0.${bodies.length + 1}`,
      )
      expect(response.statusCode, row.name).toBe(401)
      bodies.push(response.body)
    }
    expect(new Set(bodies).size).toBe(1)
  })

  it('lets exactly one of two concurrent accepts win (AC8)', async () => {
    const w = await world()
    const { token } = (await invite(w, 'new@example.com')).json()
    const results = await Promise.all([accept(w.app, token), accept(w.app, token)])
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401])
    const users = await getTestDb()
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'new@example.com')
      .execute()
    expect(users).toHaveLength(1)
  })
})

describe('the accept limit (AC9)', () => {
  it('blocks the 11th attempt of an address until 15 minutes pass', async () => {
    const w = await world()
    const { token } = (await invite(w, 'new@example.com')).json()
    for (let i = 0; i < 10; i++) {
      expect((await accept(w.app, 'wrong', undefined, '10.1.1.1')).statusCode).toBe(401)
    }
    const blocked = await accept(w.app, token, undefined, '10.1.1.1')
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json().error).toBe('rate_limited')
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)
    expect((await accept(w.app, token, undefined, '10.2.2.2')).statusCode).toBe(200)
    now = new Date(NOW.getTime() + 15 * 60_000)
    const { token: again } = (await invite(w, 'again@example.com')).json()
    expect((await accept(w.app, again, undefined, '10.1.1.1')).statusCode).toBe(200)
  })

  it('counts a body that fails the schema, and not a success', async () => {
    const w = await world()
    for (let i = 0; i < 10; i++) {
      const bad = await w.app.inject({
        method: 'POST',
        url: '/api/auth/invitation/accept',
        payload: { token: 'x' },
        remoteAddress: '10.3.3.3',
      })
      expect(bad.statusCode).toBe(400)
    }
    expect((await accept(w.app, 'x', undefined, '10.3.3.3')).statusCode).toBe(429)
    for (let i = 0; i < 11; i++) {
      const { token } = (await invite(w, `p${i}@example.com`)).json()
      expect((await accept(w.app, token, undefined, '10.4.4.4')).statusCode).toBe(200)
    }
  })

  it('does not block failed sign-ins below the sign-in limit', async () => {
    const w = await world()
    for (let i = 0; i < 10; i++) {
      const response = await w.app.inject({
        method: 'POST',
        url: '/api/auth/sign-in',
        payload: { email: 'owner@example.com', password: 'wrong password!!' },
      })
      expect(response.statusCode).toBe(401)
    }
    expect(TEST_PASSWORD.length).toBeGreaterThan(10)
  })
})

describe('local mode (AC10)', () => {
  it('answers 404 on the four routes', async () => {
    const app = await buildTestApp()
    const id = '00000000-0000-4000-8000-000000000000'
    const calls = [
      { method: 'POST', url: '/api/projects/INV/invitations', payload: { email: 'a@example.com' } },
      { method: 'GET', url: '/api/projects/INV/invitations' },
      { method: 'DELETE', url: `/api/projects/INV/invitations/${id}` },
      {
        method: 'POST',
        url: '/api/auth/invitation/accept',
        payload: { token: 't', password: 'a-long-enough-password' },
      },
    ] as const
    for (const call of calls) {
      const response = await app.inject(call)
      expect(response.statusCode, call.url).toBe(404)
      expect(response.json().error).toBe('not_found')
    }
  })
})
