import { describe, expect, it } from 'vitest'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { ConfigurationError, loadRunnerConfig } from '../../src/config.js'

const BASE = { RUNNER_KEY: 'k'.repeat(32) }

describe('loadRunnerConfig', () => {
  it('fills the defaults', () => {
    expect(loadRunnerConfig(BASE)).toEqual({
      boardUrl: 'http://127.0.0.1:4100',
      runnerKey: BASE.RUNNER_KEY,
      runnerId: hostname(),
      claudeBin: 'claude',
      ghBin: null,
      home: join(homedir(), '.aidp'),
      testTimeoutMs: 1_800_000,
      claimWaitMs: 30_000,
      heartbeatMs: 30_000,
      pauseGraceMs: 60_000,
      stopGraceMs: 10_000,
      markerPollMs: 500,
      contextCeilingTokens: 150_000,
      boardProjectKey: 'AIDP',
      allowUntested: false,
    })
  })

  const UNTESTED_ROWS: { name: string; value: string | undefined; allowed: boolean | 'refused' }[] =
    [
      { name: 'unset', value: undefined, allowed: false },
      { name: 'empty', value: '', allowed: false },
      { name: 'false', value: 'false', allowed: false },
      { name: 'true', value: 'true', allowed: true },
      { name: 'padded true', value: ' true ', allowed: true },
      { name: 'yes', value: 'yes', allowed: 'refused' },
      { name: '1', value: '1', allowed: 'refused' },
      { name: 'TRUE', value: 'TRUE', allowed: 'refused' },
    ]
  it.each(UNTESTED_ROWS)('reads CLAUDE_ALLOW_UNTESTED $name', ({ value, allowed }) => {
    const env = value === undefined ? BASE : { ...BASE, CLAUDE_ALLOW_UNTESTED: value }
    if (allowed === 'refused') {
      expect(() => loadRunnerConfig(env)).toThrow(ConfigurationError)
      expect(() => loadRunnerConfig(env)).toThrow(
        'Invalid configuration: CLAUDE_ALLOW_UNTESTED must be true or false',
      )
    } else expect(loadRunnerConfig(env).allowUntested).toBe(allowed)
  })

  it.each([
    ['absent', undefined, 'AIDP'],
    ['empty', '', 'AIDP'],
    ['padded', '  BRD  ', 'BRD'],
  ])('reads the board project key when %s', (_n, value, expected) => {
    const env = value === undefined ? BASE : { ...BASE, BOARD_PROJECT_KEY: value }
    expect(loadRunnerConfig(env).boardProjectKey).toBe(expected)
  })

  it.each([
    ['no override', {}, 1_800_000],
    ['an override', { TEST_TIMEOUT_MS: '60000' }, 60_000],
  ])('takes the test timeout from %s', (_name, extra, expected) => {
    expect(loadRunnerConfig({ ...BASE, ...extra }).testTimeoutMs).toBe(expected)
  })

  it.each([
    ['no override', {}, 150_000],
    ['an override', { CONTEXT_CEILING_TOKENS: '90000' }, 90_000],
  ])('takes the context ceiling from %s', (_name, extra, expected) => {
    expect(loadRunnerConfig({ ...BASE, ...extra }).contextCeilingTokens).toBe(expected)
  })

  it.each(['0', 'abc'])('refuses a context ceiling of %s', (value) => {
    expect(() => loadRunnerConfig({ ...BASE, CONTEXT_CEILING_TOKENS: value })).toThrow(
      'Invalid configuration: CONTEXT_CEILING_TOKENS must be a positive integer',
    )
  })

  it('ignores a RUN_SLOTS still set (AC4)', () => {
    const loaded = loadRunnerConfig({ ...BASE, RUN_SLOTS: 'abc' })
    expect(loaded).not.toHaveProperty('runSlots')
  })

  // An unset or empty GH_BIN is kept as unset, not as `gh`: the runner may then start without
  // the GitHub CLI, while a value the owner set must name one (AIDP-298).
  it.each([
    ['unset', {}, null],
    ['empty', { GH_BIN: '' }, null],
    ['blank', { GH_BIN: '  ' }, null],
    ['a bare name', { GH_BIN: 'gh' }, 'gh'],
    ['a path, trimmed', { GH_BIN: ' C:\\tools\\gh.exe ' }, 'C:\\tools\\gh.exe'],
  ])('keeps GH_BIN %s', (_name, extra, expected) => {
    expect(loadRunnerConfig({ ...BASE, ...extra }).ghBin).toBe(expected)
  })

  it.each([
    ['loopback', 'http://127.0.0.1:4100', ['.aidp']],
    ['a hosted board', 'https://board.example.com', ['.aidp', 'boards', 'board.example.com']],
    [
      'a hosted board on a port',
      'https://board.example.com:8443',
      ['.aidp', 'boards', 'board.example.com-8443'],
    ],
  ])('keeps a home of its own for %s (AC15)', (_name, url, parts) => {
    const loaded = loadRunnerConfig({ ...BASE, BOARD_URL: url })
    expect(loaded.home).toBe(join(homedir(), ...parts))
    expect(loadRunnerConfig({ ...BASE, BOARD_URL: url, BOARD_HOME: '/set' }).home).toBe('/set')
  })

  it.each([
    ['http://board.example.com', 'refused'],
    ['http://127.0.0.1:4100', 'loaded'],
    ['http://localhost:4100', 'loaded'],
    ['https://board.example.com', 'loaded'],
  ])('AC18: the board URL %s is %s', (url, expected) => {
    const load = () => loadRunnerConfig({ ...BASE, BOARD_URL: url })
    if (expected === 'loaded') expect(load().boardUrl).toBe(url)
    else {
      expect(load).toThrow(ConfigurationError)
      expect(load).toThrow(
        'Invalid configuration: BOARD_URL must be https unless the board is on this machine',
      )
    }
  })

  it('drops a trailing slash from the board URL', () => {
    expect(loadRunnerConfig({ ...BASE, BOARD_URL: 'http://127.0.0.1:4100/' }).boardUrl).toBe(
      'http://127.0.0.1:4100',
    )
  })

  it.each([
    ['no runner key', {}, 'Invalid configuration: RUNNER_KEY is required'],
    [
      'a test timeout of zero',
      { ...BASE, TEST_TIMEOUT_MS: '0' },
      'Invalid configuration: TEST_TIMEOUT_MS must be a positive integer',
    ],
  ])('refuses %s', (_name, env, message) => {
    expect(() => loadRunnerConfig(env)).toThrow(ConfigurationError)
    expect(() => loadRunnerConfig(env)).toThrow(message)
  })
})
