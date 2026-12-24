import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addUser } from '../../src/modules/auth/users.service.js'
import { hashToken } from '../../src/shared/tokens.js'
import { startFakeGithub, startFakeOidc, type FakeGithub, type FakeOidc } from './fake-providers.js'
import type { RepoKeeper } from '../../src/modules/projects/repo-keeper.js'
import {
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

const HTTPS = 'https://board.example.com'
const hostedConfig = { authMode: 'hosted' as const }

describe('cookies and headers behind HTTPS (AC3)', () => {
  it('marks every cookie Secure and sends the three headers when PUBLIC_URL is https', async () => {
    const app = await buildTestApp({
      config: {
        ...hostedConfig,
        publicUrl: HTTPS,
        allowedHosts: ['localhost', 'board.example.com'],
      },
    })
    const user = await createUser('a@x.io')
    const signedIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: 'a@x.io', password: user.password },
    })
    expect(signedIn.statusCode).toBe(200)
    const cookie = String(signedIn.headers['set-cookie'])
    expect(cookie).toMatch(/; Secure/)
    const session = cookie.split(';')[0]!
    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-out',
      headers: { cookie: session },
    })
    expect(String(out.headers['set-cookie'])).toMatch(/Max-Age=0.*; Secure|; Secure.*Max-Age=0/)
    const health = await app.inject({ method: 'GET', url: '/api/health' })
    expect(
      Number(/max-age=(\d+)/i.exec(String(health.headers['strict-transport-security']))?.[1]),
    ).toBeGreaterThanOrEqual(15_552_000)
    expect(health.headers['x-content-type-options']).toBe('nosniff')
    expect(health.headers['x-frame-options']).toBe('DENY')
    await app.close()
  })

  it.each([
    ['no PUBLIC_URL', {}],
    ['an http PUBLIC_URL', { publicUrl: 'http://board.example.com' }],
  ])('leaves cookies and headers as they were with %s', async (_name, extra) => {
    const app = await buildTestApp({ config: { ...hostedConfig, ...extra } })
    const user = await createUser('a@x.io')
    const signedIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: 'a@x.io', password: user.password },
    })
    expect(String(signedIn.headers['set-cookie'])).not.toContain('Secure')
    expect(signedIn.headers['strict-transport-security']).toBeUndefined()
    await app.close()
  })
})

const keeper: RepoKeeper = {
  folder: (key) => `/kept/${key}`,
  ensure: async (key) => `/kept/${key}`,
  inBase: async (path, _base, check) => check(path),
}
const project = (extra: Record<string, unknown> = {}) => ({
  key: 'AAA',
  name: 'AAA',
  github_repo: 'acme/aaa',
  base_branch: 'main',
  ...extra,
})

describe('a hosted project has no repository path (AC13)', () => {
  it.each([
    ['hosted', hostedConfig, true],
    ['local', {}, false],
  ] as const)('on a %s board', async (_name, config, refused) => {
    let inspected = 0
    const app = await buildTestApp({
      config,
      repoKeeper: keeper,
      repoInspector: {
        inspect: async () => {
          inspected += 1
          return { isGitRepo: true, remotes: ['git@github.com:acme/aaa.git'] }
        },
        commandExists: async () => 'yes' as const,
      },
    })
    let headers: Record<string, string> = {}
    if (refused) {
      await createUser('a@x.io')
      headers = { cookie: await signIn(app, 'a@x.io') }
    }
    const withPath = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: project({ repo_path: '/somewhere' }),
    })
    if (refused) {
      expect(withPath.statusCode).toBe(400)
      expect(withPath.json().error).toBe('validation_error')
      expect(withPath.json().details).toEqual({ field: 'repo_path', reason: 'not_allowed_hosted' })
    } else {
      expect(withPath.statusCode).toBe(201)
    }
    const made = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: project({ key: 'BBB', github_repo: 'acme/bbb' }),
    })
    expect(made.statusCode).toBe(201)
    const patchPath = await app.inject({
      method: 'PATCH',
      url: '/api/projects/BBB',
      headers,
      payload: { repo_path: '/elsewhere' },
    })
    if (refused) {
      expect(patchPath.statusCode).toBe(400)
      expect(patchPath.json().details).toEqual({ field: 'repo_path', reason: 'not_allowed_hosted' })
      expect(inspected).toBe(0)
    }
    const patchNull = await app.inject({
      method: 'PATCH',
      url: '/api/projects/BBB',
      headers,
      payload: { repo_path: null, batch_suggest: 'one' },
    })
    expect(patchNull.statusCode, patchNull.body).toBe(200)
    await app.close()
  })
})

let oidc: FakeOidc
let github: FakeGithub
beforeAll(async () => {
  oidc = await startFakeOidc('board-client')
  github = await startFakeGithub()
})
afterAll(async () => {
  await oidc.close()
  await github.close()
})

const providerConfig = () => ({
  authMode: 'hosted' as const,
  publicUrl: HTTPS,
  oidc: { issuer: oidc.issuer, clientId: 'board-client', clientSecret: 'secret', name: 'Acme SSO' },
  github: { clientId: 'gh-client', clientSecret: 'gh-secret', url: github.url },
  githubApiUrl: github.url,
})
const providerApp = (extra: Parameters<typeof buildTestApp>[0] = {}) =>
  buildTestApp({ ...extra, config: { ...providerConfig(), ...extra.config } })

type Provider = 'oidc' | 'github'

async function begin(app: FastifyInstance, provider: Provider, invitation?: string) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/auth/${provider}/start`,
    payload: invitation === undefined ? {} : { invitation },
  })
  const url = new URL(response.json().url)
  return {
    response,
    url,
    login: String(response.headers['set-cookie']).split(';')[0]!,
    state: url.searchParams.get('state')!,
    nonce: url.searchParams.get('nonce')!,
  }
}

const callback = (
  app: FastifyInstance,
  provider: Provider,
  query: Record<string, string>,
  cookie?: string,
) =>
  app.inject({
    method: 'GET',
    url: `/api/auth/${provider}/callback?${new URLSearchParams(query)}`,
    headers: cookie === undefined ? {} : { cookie },
  })

/** The whole OpenID Connect trip for one ID token; the token's nonce is the one `start` sent. */
async function oidcTrip(
  app: FastifyInstance,
  token: { sub: string; email?: string; email_verified?: boolean } & Record<string, unknown>,
  invitation?: string,
) {
  const trip = await begin(app, 'oidc', invitation)
  const code = await oidc.code({ nonce: trip.nonce, ...token } as Parameters<typeof oidc.code>[0])
  return callback(app, 'oidc', { code, state: trip.state }, trip.login)
}

const cookiesOf = (response: { headers: Record<string, unknown> }): string[] =>
  [response.headers['set-cookie']].flat().map(String)
const sessionOf = (response: { headers: Record<string, unknown> }): string | undefined =>
  cookiesOf(response)
    .find((c) => c.startsWith('board_session=') && !c.startsWith('board_session=;'))
    ?.split(';')[0]

const counts = async () => ({
  users: Number(
    (
      await getTestDb()
        .selectFrom('users')
        .select((eb) => eb.fn.countAll().as('n'))
        .executeTakeFirst()
    )?.n,
  ),
  identities: Number(
    (
      await getTestDb()
        .selectFrom('user_identities')
        .select((eb) => eb.fn.countAll().as('n'))
        .executeTakeFirst()
    )?.n,
  ),
})

describe('limits on password sign-in (AC4)', () => {
  const failing = (app: FastifyInstance, forwarded: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      headers: { 'x-forwarded-for': forwarded },
      payload: { email: 'nobody@x.io', password: 'wrong password here' },
    })

  it('counts by the rightmost forwarded address when one proxy is trusted', async () => {
    const app = await buildTestApp({ config: { authMode: 'hosted', trustProxy: true } })
    for (let i = 0; i < 10; i++) expect((await failing(app, '203.0.113.7')).statusCode).toBe(401)
    expect((await failing(app, '203.0.113.7')).statusCode).toBe(429)
    expect((await failing(app, '203.0.113.8')).statusCode).toBe(401)
    for (let i = 0; i < 10; i++) {
      expect((await failing(app, `198.51.100.${i + 1}, 203.0.113.9`)).statusCode).toBe(401)
    }
    expect((await failing(app, '198.51.100.99, 203.0.113.9')).statusCode).toBe(429)
    expect((await failing(app, '198.51.100.1')).statusCode).toBe(401)
    await app.close()
  })

  it('ignores forwarding headers when no proxy is trusted', async () => {
    const app = await buildTestApp({ config: { authMode: 'hosted' } })
    for (let i = 0; i < 10; i++) expect((await failing(app, '203.0.113.7')).statusCode).toBe(401)
    expect((await failing(app, '203.0.113.7')).statusCode).toBe(429)
    expect((await failing(app, '203.0.113.8')).statusCode).toBe(429)
    await app.close()
  })
})

describe('what a board offers (AC6)', () => {
  it('lists the password alone while no provider is configured', async () => {
    const app = await buildTestApp({ config: { authMode: 'hosted' } })
    const response = await app.inject({ method: 'GET', url: '/api/auth/providers' })
    expect(response.json()).toEqual({ password: true, oidc: null, github: false })
    await app.close()
  })

  it('lists the providers and shuts the password routes once one is configured', async () => {
    const app = await providerApp()
    const response = await app.inject({ method: 'GET', url: '/api/auth/providers' })
    expect(response.json()).toEqual({ password: false, oidc: { name: 'Acme SSO' }, github: true })
    await createUser('a@x.io')
    const trip = await oidcTrip(app, { sub: 'u1', email: 'a@x.io', email_verified: true })
    expect(trip.statusCode).toBe(302)
    const cookie = sessionOf(trip)!
    for (const url of ['/api/auth/sign-in', '/api/auth/password', '/api/auth/invitation/accept']) {
      const refused = await app.inject({ method: 'POST', url, headers: { cookie }, payload: {} })
      expect(refused.statusCode, url).toBe(404)
      expect(refused.json().error).toBe('not_found')
    }
    await app.close()
  })

  it('answers 404 in local mode', async () => {
    const app = await buildTestApp()
    const response = await app.inject({ method: 'GET', url: '/api/auth/providers' })
    expect(response.statusCode).toBe(404)
    await app.close()
  })

  it('keeps sign-out and me, and answers 401 to a restricted session', async () => {
    const before = await buildTestApp({ config: { authMode: 'hosted' } })
    const made = await addUser(getTestDb(), 'new@x.io')
    const cookie = await signIn(before, 'new@x.io', made.password)
    expect(
      (await before.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
    ).toBe(200)
    await before.close()
    const app = await providerApp()
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
    expect(me.statusCode).toBe(401)
    const out = await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { cookie } })
    expect(out.statusCode).toBe(204)
    await app.close()
  })
})

describe('signing in with OpenID Connect (AC7, AC8)', () => {
  it('starts with state, PKCE and nonce, signs in in another letter case, and links the identity', async () => {
    const app = await providerApp()
    const user = await createUser('Person@Example.com')
    const trip = await begin(app, 'oidc')
    expect(trip.url.origin).toBe(oidc.issuer)
    expect(trip.url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(trip.state).toBeTruthy()
    expect(trip.nonce).toBeTruthy()
    const cookie = String(trip.response.headers['set-cookie'])
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Path=/api/auth')
    const code = await oidc.code({
      sub: 'subject-1',
      email: 'PERSON@example.com',
      email_verified: true,
      nonce: trip.nonce,
    })
    const done = await callback(app, 'oidc', { code, state: trip.state }, trip.login)
    expect(done.statusCode).toBe(302)
    expect(done.headers.location).toBe('/?signed_in=1')
    const session = sessionOf(done)!
    expect(session).toBeTruthy()
    const identity = await getTestDb().selectFrom('user_identities').selectAll().execute()
    expect(identity).toMatchObject([
      { user_id: user.id, provider: `oidc:${oidc.issuer}`, subject: 'subject-1' },
    ])
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: session },
    })
    expect(me.json().user.id).toBe(user.id)
    const again = await oidcTrip(app, {
      sub: 'subject-1',
      email: 'changed@example.com',
      email_verified: true,
    })
    expect(again.headers.location).toBe('/?signed_in=1')
    const me2 = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: sessionOf(again)! },
    })
    expect(me2.json().user.id).toBe(user.id)
    await app.close()
  })

  const failures: [
    string,
    (
      trip: Awaited<ReturnType<typeof begin>>,
    ) => Promise<{ query: Record<string, string>; cookie?: string }>,
  ][] = [
    [
      'a wrong state',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'p@x.io',
            email_verified: true,
            nonce: t.nonce,
          }),
          state: 'wrong',
        },
        cookie: t.login,
      }),
    ],
    [
      'no login cookie',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'p@x.io',
            email_verified: true,
            nonce: t.nonce,
          }),
          state: t.state,
        },
      }),
    ],
    [
      'a wrong nonce',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'p@x.io',
            email_verified: true,
            nonce: 'other',
          }),
          state: t.state,
        },
        cookie: t.login,
      }),
    ],
    [
      'a wrong audience',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'p@x.io',
            email_verified: true,
            nonce: t.nonce,
            aud: 'someone-else',
          }),
          state: t.state,
        },
        cookie: t.login,
      }),
    ],
    [
      'an expired token',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'p@x.io',
            email_verified: true,
            nonce: t.nonce,
            expiresIn: -600,
          }),
          state: t.state,
        },
        cookie: t.login,
      }),
    ],
    [
      'an unverified email',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'p@x.io',
            email_verified: false,
            nonce: t.nonce,
          }),
          state: t.state,
        },
        cookie: t.login,
      }),
    ],
    [
      'an email with no account',
      async (t) => ({
        query: {
          code: await oidc.code({
            sub: 'u',
            email: 'stranger@x.io',
            email_verified: true,
            nonce: t.nonce,
          }),
          state: t.state,
        },
        cookie: t.login,
      }),
    ],
    [
      'a provider error',
      async (t) => ({ query: { error: 'access_denied', state: t.state }, cookie: t.login }),
    ],
    [
      'a code the provider refuses',
      async (t) => ({ query: { code: oidc.failingCode(), state: t.state }, cookie: t.login }),
    ],
  ]
  it.each(failures)('refuses %s the same way and makes no row', async (_name, make) => {
    const app = await providerApp()
    await createUser('p@x.io')
    const before = await counts()
    const trip = await begin(app, 'oidc')
    const { query, cookie } = await make(trip)
    const done = await callback(app, 'oidc', query, cookie)
    expect(done.statusCode).toBe(302)
    expect(done.headers.location).toBe('/?sign_in=failed')
    expect(sessionOf(done)).toBeUndefined()
    expect(await counts()).toEqual(before)
    await app.close()
  })
})

describe('an invitation through a provider (AC9)', () => {
  async function invite(email: string) {
    const owner = await createUser('owner@x.io')
    const projectId = await createProject('INV', owner.id)
    await getTestDb()
      .insertInto('invitations')
      .values({
        project_id: projectId,
        email,
        token_hash: hashToken('the-token'),
        invited_by: owner.id,
        expires_at: new Date(Date.now() + 86_400_000),
      })
      .execute()
    return projectId
  }

  it('makes the account of the invited email, a member with no password', async () => {
    const app = await providerApp()
    const projectId = await invite('new@example.com')
    const done = await oidcTrip(
      app,
      { sub: 'n1', email: 'NEW@example.com', email_verified: true },
      'the-token',
    )
    expect(done.headers.location).toBe('/?signed_in=1')
    expect(sessionOf(done)).toBeTruthy()
    const user = await getTestDb()
      .selectFrom('users')
      .selectAll()
      .where('email', '=', 'new@example.com')
      .executeTakeFirstOrThrow()
    expect(user.password_hash).toBeNull()
    expect(user.must_change_password).toBe(false)
    const member = await getTestDb()
      .selectFrom('project_members')
      .select('role')
      .where('user_id', '=', user.id)
      .where('project_id', '=', projectId)
      .executeTakeFirst()
    expect(member?.role).toBe('member')
    expect(await getTestDb().selectFrom('invitations').selectAll().execute()).toHaveLength(0)
    expect((await counts()).identities).toBe(1)
    await app.close()
  })

  it('keeps the invitation when the verified email is another one', async () => {
    const app = await providerApp()
    await invite('new@example.com')
    const before = await counts()
    const done = await oidcTrip(
      app,
      { sub: 'o1', email: 'other@example.com', email_verified: true },
      'the-token',
    )
    expect(done.headers.location).toBe('/?sign_in=failed')
    expect(await counts()).toEqual(before)
    expect(await getTestDb().selectFrom('invitations').selectAll().execute()).toHaveLength(1)
    const later = await oidcTrip(
      app,
      { sub: 'n1', email: 'new@example.com', email_verified: true },
      'the-token',
    )
    expect(later.headers.location).toBe('/?signed_in=1')
    await app.close()
  })
})

describe('signing in with GitHub (AC10)', () => {
  const emails = (primary: boolean, verified: boolean) => [
    { email: 'other@x.io', primary: !primary, verified: true },
    { email: 'g@x.io', primary, verified },
  ]
  it.each([
    ['a primary verified email with an account', emails(true, true), '/?signed_in=1'],
    [
      'only a non-primary email verified',
      [
        { email: 'g@x.io', primary: false, verified: true },
        { email: 'z@x.io', primary: true, verified: false },
      ],
      '/?sign_in=failed',
    ],
    ['an unverified primary email', emails(true, false), '/?sign_in=failed'],
  ])('%s', async (_name, list, location) => {
    const app = await providerApp()
    const user = await createUser('g@x.io')
    const trip = await begin(app, 'github')
    expect(trip.url.origin).toBe(github.url)
    expect(trip.url.searchParams.get('code_challenge_method')).toBe('S256')
    const code = github.code({ id: 4242, emails: list })
    const done = await callback(app, 'github', { code, state: trip.state }, trip.login)
    expect(done.headers.location).toBe(location)
    const rows = await getTestDb().selectFrom('user_identities').selectAll().execute()
    if (location === '/?signed_in=1') {
      expect(rows).toMatchObject([{ user_id: user.id, provider: 'github', subject: '4242' }])
    } else {
      expect(rows).toHaveLength(0)
    }
    await app.close()
  })
})

describe('a one-time password and a provider (AC11)', () => {
  it('clears must_change_password on the first provider sign-in', async () => {
    const before = await buildTestApp({ config: { authMode: 'hosted' } })
    const made = await addUser(getTestDb(), 'op@x.io')
    await before.close()
    const app = await providerApp()
    const done = await oidcTrip(app, { sub: 'op1', email: 'op@x.io', email_verified: true })
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: sessionOf(done)! },
    })
    expect(me.statusCode).toBe(200)
    expect(me.json().user.must_change_password).toBe(false)
    expect(made.password).toBeTruthy()
    await app.close()
  })
})

describe('limits (AC12)', () => {
  let now = new Date('2026-01-01T00:00:00Z')
  const clock = () => now
  beforeEach(() => {
    now = new Date('2026-01-01T00:00:00Z')
  })
  const wrong = (app: FastifyInstance, password = 'wrong password here') =>
    app.inject({ method: 'POST', url: '/api/auth/sign-in', payload: { email: 'a@x.io', password } })

  it('limits password sign-in for fifteen minutes, apart from invitation accepts', async () => {
    const app = await buildTestApp({ config: { authMode: 'hosted' }, clock })
    await createUser('a@x.io')
    for (let i = 0; i < 10; i++) {
      const accept = await app.inject({
        method: 'POST',
        url: '/api/auth/invitation/accept',
        payload: { token: 'nope', password: 'a long enough password' },
      })
      expect(accept.statusCode).toBe(401)
    }
    expect((await wrong(app, TEST_PASSWORD)).statusCode).toBe(200)
    for (let i = 0; i < 10; i++) expect((await wrong(app)).statusCode).toBe(401)
    const eleventh = await wrong(app)
    expect(eleventh.statusCode).toBe(429)
    expect(eleventh.json().error).toBe('rate_limited')
    expect(Number(eleventh.headers['retry-after'])).toBeGreaterThan(0)
    expect((await wrong(app, TEST_PASSWORD)).statusCode).toBe(429)
    now = new Date(now.getTime() + 16 * 60_000)
    expect((await wrong(app, TEST_PASSWORD)).statusCode).toBe(200)
    await app.close()
  })

  it('limits the two callbacks together, and never reaches the provider once limited', async () => {
    const app = await providerApp({ clock })
    for (let i = 0; i < 10; i++) {
      const provider: Provider = i % 2 === 0 ? 'oidc' : 'github'
      expect((await callback(app, provider, { code: 'x', state: 'y' })).statusCode).toBe(302)
    }
    const tokens = oidc.tokenRequests()
    const ghRequests = github.requests()
    for (const provider of ['oidc', 'github'] as const) {
      const trip = await begin(app, provider)
      const code =
        provider === 'oidc'
          ? await oidc.code({ sub: 'z', email: 'z@x.io', email_verified: true, nonce: trip.nonce })
          : github.code({ id: 1, emails: [] })
      const limited = await callback(app, provider, { code, state: trip.state }, trip.login)
      expect(limited.statusCode).toBe(429)
      expect(limited.headers['retry-after']).toBeDefined()
    }
    expect(oidc.tokenRequests()).toBe(tokens)
    expect(github.requests()).toBe(ghRequests)
    await app.close()
  })
})
