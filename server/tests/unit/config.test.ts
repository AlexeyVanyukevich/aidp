import { randomBytes } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import { boardHome } from '@board/platform'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'

const BASE = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5435/board',
  RUNNER_KEY: 'k'.repeat(32),
}

describe('loadConfig', () => {
  it('fills the defaults', () => {
    expect(loadConfig(BASE)).toEqual({
      databaseUrl: BASE.DATABASE_URL,
      port: 4100,
      host: '127.0.0.1',
      allowedHosts: ['localhost', '127.0.0.1'],
      runnerKey: BASE.RUNNER_KEY,
      logLevel: 'info',
      prPollMs: 180_000,
      claimWaitMs: 30_000,
      sweepMs: 60_000,
      trustProxy: false,
      ghBin: 'gh',
      githubApiUrl: 'https://api.github.com',
      authMode: 'local',
      home: boardHome({}, homedir()),
      machineId: hostname(),
      cloneBase: 'https://github.com',
    })
  })

  it.each(['http://127.0.0.1:4100', 'https://board.example.com', 'https://board.example.com:8443'])(
    'AC15: keeps the server’s home whatever BOARD_URL %s says',
    (url) => {
      const env = { ...BASE, BOARD_URL: url }
      expect(loadConfig(env).home).toBe(boardHome({}, homedir()))
      expect(loadConfig({ ...env, BOARD_HOME: '/set' }).home).toBe('/set')
    },
  )

  const MACHINES: { name: string; env: Record<string, string>; expected: () => string }[] = [
    { name: 'unset', env: {}, expected: () => hostname() },
    { name: 'blank', env: { MACHINE_ID: '   ' }, expected: () => hostname() },
    { name: 'padded', env: { MACHINE_ID: '  box-a ' }, expected: () => 'box-a' },
    { name: 'plain', env: { MACHINE_ID: 'box-b' }, expected: () => 'box-b' },
  ]
  it.each(MACHINES)('AC1: names the machine when MACHINE_ID is $name', ({ env, expected }) => {
    expect(loadConfig({ ...BASE, ...env }).machineId).toBe(expected())
  })

  it('takes a 32-byte SECRETS_KEY, and starts without one', () => {
    const key = Buffer.alloc(32, 7)
    expect(loadConfig({ ...BASE, SECRETS_KEY: key.toString('base64') }).secretsKey).toEqual(key)
    expect(loadConfig(BASE).secretsKey).toBeUndefined()
  })

  it.each([
    ['too short', Buffer.alloc(16).toString('base64')],
    ['not base64', 'not a key at all, not a key at all, not!!'],
  ])('refuses a SECRETS_KEY that is %s', (_name, value) => {
    expect(() => loadConfig({ ...BASE, SECRETS_KEY: value })).toThrow(
      'Invalid configuration: SECRETS_KEY',
    )
  })

  it.each([
    ['unset', undefined, 'https://github.com'],
    ['a local folder', '/tmp/origins', '/tmp/origins'],
    ['a trailing slash', 'https://git.example/', 'https://git.example'],
  ])('GIT_CLONE_BASE %s', (_name, value, expected) => {
    const env = value === undefined ? BASE : { ...BASE, GIT_CLONE_BASE: value }
    expect(loadConfig(env).cloneBase).toBe(expected)
  })

  it('AC5: no longer reads RESUME_AT_RESET: the board stores that setting', () => {
    const config = loadConfig({ ...BASE, RESUME_AT_RESET: 'true' })
    expect('resumeAtReset' in config).toBe(false)
    expect(loadConfig({ ...BASE, RESUME_AT_RESET: 'yes' })).toEqual(loadConfig(BASE))
  })

  // The generated form `./run dev` writes: base64 of 32 random bytes.
  it('AC19: accepts a SECRETS_KEY made as ./run dev makes it', () => {
    const key = randomBytes(32)
    expect(loadConfig({ ...BASE, SECRETS_KEY: key.toString('base64') }).secretsKey).toEqual(key)
  })

  it.each([
    { name: 'SWEEP_MS', field: 'sweepMs', value: '5000', expected: 5_000, fallback: 60_000 },
    { name: 'PR_POLL_MS', field: 'prPollMs', value: '7000', expected: 7_000, fallback: 180_000 },
    {
      name: 'CLAIM_WAIT_MS',
      field: 'claimWaitMs',
      value: '9000',
      expected: 9_000,
      fallback: 30_000,
    },
  ] as const)(
    'AC22: $name is read, with its default',
    ({ name, field, value, expected, fallback }) => {
      expect(loadConfig({ ...BASE, [name]: value })[field]).toBe(expected)
      expect(loadConfig(BASE)[field]).toBe(fallback)
    },
  )

  it.each([
    ['unset', undefined, 'local'],
    ['local', 'local', 'local'],
    ['hosted', 'hosted', 'hosted'],
  ])('AC1: AUTH_MODE %s', (_name, value, expected) => {
    const env = value === undefined ? BASE : { ...BASE, AUTH_MODE: value }
    expect(loadConfig(env).authMode).toBe(expected)
  })

  it('AC1: AUTH_MODE nope stops the start', () => {
    expect(() => loadConfig({ ...BASE, AUTH_MODE: 'nope' })).toThrow(
      'Invalid configuration: AUTH_MODE must be local or hosted',
    )
  })

  it('reads GH_BIN, trimmed, as the gh the server starts', () => {
    expect(loadConfig({ ...BASE, GH_BIN: ' C:\\tools\\gh.exe ' }).ghBin).toBe('C:\\tools\\gh.exe')
    expect(loadConfig({ ...BASE, GH_BIN: '  ' }).ghBin).toBe('gh')
  })

  it('reads how often the sweeper runs', () => {
    expect(loadConfig({ ...BASE, SWEEP_MS: '5000' }).sweepMs).toBe(5_000)
  })

  it('reads a comma-separated host list, trimmed and lower-cased', () => {
    const config = loadConfig({ ...BASE, ALLOWED_HOSTS: ' localhost, Board.Local ' })
    expect(config.allowedHosts).toEqual(['localhost', 'board.local'])
  })

  it.each([
    ['no database', { ...BASE, DATABASE_URL: '' }, /DATABASE_URL is required/],
    ['no runner key', { ...BASE, RUNNER_KEY: '' }, /RUNNER_KEY is required/],
    ['a short runner key', { ...BASE, RUNNER_KEY: 'short' }, /RUNNER_KEY must be/],
    ['a port that is not a number', { ...BASE, PORT: 'abc' }, /PORT must be/],
    ['a port of zero', { ...BASE, PORT: '0' }, /PORT must be/],
    ['a sweep interval of zero', { ...BASE, SWEEP_MS: '0' }, /SWEEP_MS must be/],
    ['an empty host list', { ...BASE, ALLOWED_HOSTS: ' , ' }, /ALLOWED_HOSTS/],
  ])('refuses %s', (_name, env, message) => {
    expect(() => loadConfig(env)).toThrow(message)
  })

  it.each([
    ['hosted with the runner key unset', { AUTH_MODE: 'hosted', RUNNER_KEY: undefined }],
    ['hosted with a short runner key', { AUTH_MODE: 'hosted', RUNNER_KEY: 'short' }],
  ])('AC1: loads %s', (_name, env) => {
    expect(() => loadConfig({ ...BASE, ...env })).not.toThrow()
  })

  const HOSTED = { ...BASE, AUTH_MODE: 'hosted' }
  const HTTPS = 'https://board.example.com'

  it.each([
    ['unset', BASE, '127.0.0.1'],
    ['localhost', { ...BASE, HOST: 'localhost' }, 'localhost'],
    [
      '0.0.0.0 on a hosted board with an https address',
      { ...HOSTED, HOST: '0.0.0.0', PUBLIC_URL: HTTPS },
      '0.0.0.0',
    ],
  ])('AC1: HOST %s', (_name, env, expected) => {
    expect(loadConfig(env).host).toBe(expected)
  })

  it.each([
    ['0.0.0.0 on a local board', { ...BASE, HOST: '0.0.0.0' }],
    ['0.0.0.0 with no PUBLIC_URL', { ...HOSTED, HOST: '0.0.0.0' }],
    [
      '0.0.0.0 with an http PUBLIC_URL',
      { ...HOSTED, HOST: '0.0.0.0', PUBLIC_URL: 'http://board.example.com' },
    ],
  ])('AC1: HOST %s is refused', (_name, env) => {
    expect(() => loadConfig(env)).toThrow('Invalid configuration: HOST')
  })

  it('AC2: PUBLIC_URL adds its lower-cased host name once', () => {
    const config = loadConfig({ ...BASE, PUBLIC_URL: 'https://Board.Example.com' })
    expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', 'board.example.com'])
    const again = loadConfig({
      ...BASE,
      ALLOWED_HOSTS: 'board.example.com',
      PUBLIC_URL: 'https://Board.Example.com/',
    })
    expect(again.allowedHosts).toEqual(['board.example.com'])
  })

  it.each([
    ['a path', 'https://board.example.com/path'],
    ['another scheme', 'ftp://x'],
    ['not a url', 'not a url'],
    ['a query', 'https://board.example.com/?a=1'],
    ['a fragment', 'https://board.example.com/#a'],
  ])('AC2: PUBLIC_URL with %s is refused', (_name, value) => {
    expect(() => loadConfig({ ...BASE, PUBLIC_URL: value })).toThrow(
      'Invalid configuration: PUBLIC_URL',
    )
  })

  it.each([
    ['true', 'true', true],
    ['false', 'false', false],
    ['unset', undefined, false],
  ])('AC2: TRUST_PROXY %s', (_name, value, expected) => {
    const env = value === undefined ? BASE : { ...BASE, TRUST_PROXY: value }
    expect(loadConfig(env).trustProxy).toBe(expected)
  })

  it('AC2: TRUST_PROXY yes is refused', () => {
    expect(() => loadConfig({ ...BASE, TRUST_PROXY: 'yes' })).toThrow('TRUST_PROXY must be')
  })

  const OIDC = {
    OIDC_ISSUER: 'https://idp.example.com',
    OIDC_CLIENT_ID: 'id',
    OIDC_CLIENT_SECRET: 'secret',
  }
  const GH = { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret' }

  it.each([
    [
      'only the issuer',
      { ...HOSTED, PUBLIC_URL: HTTPS, OIDC_ISSUER: OIDC.OIDC_ISSUER },
      'OIDC_CLIENT_ID',
    ],
    [
      'only a GitHub client id',
      { ...HOSTED, PUBLIC_URL: HTTPS, GITHUB_OAUTH_CLIENT_ID: 'id' },
      'GITHUB_OAUTH_CLIENT_SECRET',
    ],
    ['a local board', { ...BASE, PUBLIC_URL: HTTPS, ...OIDC }, 'AUTH_MODE'],
    ['no PUBLIC_URL', { ...HOSTED, ...OIDC }, 'PUBLIC_URL'],
    [
      'an http issuer',
      { ...HOSTED, PUBLIC_URL: HTTPS, ...OIDC, OIDC_ISSUER: 'http://idp.example.com' },
      'OIDC_ISSUER',
    ],
  ])('AC5: %s is refused', (_name, env, named) => {
    expect(() => loadConfig(env)).toThrow(new RegExp(`Invalid configuration: .*${named}`))
  })

  it('AC5: a loopback http issuer and a GitHub set are accepted', () => {
    const oidc = loadConfig({
      ...HOSTED,
      PUBLIC_URL: HTTPS,
      ...OIDC,
      OIDC_ISSUER: 'http://127.0.0.1:9000',
      OIDC_NAME: 'Acme',
    })
    expect(oidc.oidc).toEqual({
      issuer: 'http://127.0.0.1:9000',
      clientId: 'id',
      clientSecret: 'secret',
      name: 'Acme',
    })
    const github = loadConfig({ ...HOSTED, PUBLIC_URL: HTTPS, ...GH })
    expect(github.github).toEqual({
      clientId: 'id',
      clientSecret: 'secret',
      url: 'https://github.com',
    })
    expect(github.oidc).toBeUndefined()
    expect(loadConfig({ ...HOSTED, PUBLIC_URL: HTTPS, ...OIDC }).oidc?.name).toBe('OpenID Connect')
  })
})
