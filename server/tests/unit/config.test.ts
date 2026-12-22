import { homedir } from 'node:os'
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
      resumeAtReset: false,
      ghBin: 'gh',
      githubApiUrl: 'https://api.github.com',
      authMode: 'local',
      home: boardHome({}, homedir()),
      cloneBase: 'https://github.com',
    })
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

  it.each([
    ['unset', undefined, false],
    ['true', 'true', true],
    ['false', 'false', false],
  ])('AC7: RESUME_AT_RESET %s', (_name, value, expected) => {
    const env = value === undefined ? BASE : { ...BASE, RESUME_AT_RESET: value }
    expect(loadConfig(env).resumeAtReset).toBe(expected)
  })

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
    ['RESUME_AT_RESET set to yes', { ...BASE, RESUME_AT_RESET: 'yes' }, /RESUME_AT_RESET must be/],
    ['an empty host list', { ...BASE, ALLOWED_HOSTS: ' , ' }, /ALLOWED_HOSTS/],
  ])('refuses %s', (_name, env, message) => {
    expect(() => loadConfig(env)).toThrow(message)
  })
})
