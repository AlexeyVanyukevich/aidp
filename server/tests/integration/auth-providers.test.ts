import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { RepoKeeper } from '../../src/modules/projects/repo-keeper.js'
import { buildTestApp, closeTestDb, createUser, resetDb, signIn } from './helpers.js'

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
