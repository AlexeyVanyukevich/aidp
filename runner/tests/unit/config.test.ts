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
      claimWaitMs: 30_000,
      retryWaitsMs: [60_000, 300_000, 900_000],
      heartbeatMs: 30_000,
      pauseGraceMs: 60_000,
      stopGraceMs: 10_000,
      markerPollMs: 500,
    })
  })

  // The board holds these settings now: a variable still set has no effect on the runner.
  const MOVED: { name: string; value: string }[] = [
    { name: 'TEST_TIMEOUT_MS', value: '60000' },
    { name: 'CONTEXT_CEILING_TOKENS', value: '90000' },
    { name: 'BOARD_PROJECT_KEY', value: 'BRD' },
    { name: 'CLAUDE_ALLOW_UNTESTED', value: 'true' },
    { name: 'CLAUDE_ALLOW_UNTESTED', value: 'yes' },
    { name: 'TEST_TIMEOUT_MS', value: '0' },
  ]
  it.each(MOVED)('AC7: ignores $name=$value', ({ name, value }) => {
    const loaded = loadRunnerConfig({ ...BASE, [name]: value })
    expect(loaded).toEqual(loadRunnerConfig(BASE))
    for (const field of [
      'testTimeoutMs',
      'contextCeilingTokens',
      'boardProjectKey',
      'allowUntested',
    ])
      expect(loaded).not.toHaveProperty(field)
  })

  it('AC22: reads the timings it keeps, with their defaults', () => {
    const rows = [
      { name: 'HEARTBEAT_MS', field: 'heartbeatMs', value: 1000, fallback: 30_000 },
      { name: 'PAUSE_GRACE_MS', field: 'pauseGraceMs', value: 2000, fallback: 60_000 },
      { name: 'STOP_GRACE_MS', field: 'stopGraceMs', value: 3000, fallback: 10_000 },
      { name: 'MARKER_POLL_MS', field: 'markerPollMs', value: 40, fallback: 500 },
    ] as const
    for (const row of rows) {
      expect(loadRunnerConfig({ ...BASE, [row.name]: String(row.value) })[row.field]).toBe(
        row.value,
      )
      expect(loadRunnerConfig(BASE)[row.field]).toBe(row.fallback)
    }
  })

  const DEFAULT_WAITS = [60_000, 300_000, 900_000]
  it.each<[string, NodeJS.ProcessEnv, number[]]>([
    ['unset', {}, DEFAULT_WAITS],
    ['empty', { RETRY_WAITS_MS: '' }, DEFAULT_WAITS],
    ['blank', { RETRY_WAITS_MS: '  ' }, DEFAULT_WAITS],
    ['one wait', { RETRY_WAITS_MS: '200' }, [200]],
    ['three waits', { RETRY_WAITS_MS: '200,200,200' }, [200, 200, 200]],
    ['spaces around entries', { RETRY_WAITS_MS: ' 10 , 20 ' }, [10, 20]],
    ['five waits', { RETRY_WAITS_MS: '1,2,3,4,5' }, [1, 2, 3, 4, 5]],
  ])('reads RETRY_WAITS_MS, %s', (_name, extra, expected) => {
    expect(loadRunnerConfig({ ...BASE, ...extra }).retryWaitsMs).toEqual(expected)
  })

  it.each(['0', '-1', '1.5', 'abc', '100,,200', '100,', ',', '100,0'])(
    'refuses RETRY_WAITS_MS=%s',
    (value) => {
      const load = () => loadRunnerConfig({ ...BASE, RETRY_WAITS_MS: value })
      expect(load).toThrow(ConfigurationError)
      expect(load).toThrow(
        'Invalid configuration: RETRY_WAITS_MS must be a comma-separated list of positive integers',
      )
    },
  )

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
      'a heartbeat of zero',
      { ...BASE, HEARTBEAT_MS: '0' },
      'Invalid configuration: HEARTBEAT_MS must be a positive integer',
    ],
  ])('refuses %s', (_name, env, message) => {
    expect(() => loadRunnerConfig(env)).toThrow(ConfigurationError)
    expect(() => loadRunnerConfig(env)).toThrow(message)
  })
})
