import { describe, expect, it } from 'vitest'
import { childEnv } from '../../src/child-env.js'

interface Row {
  key: string
  removed: boolean
}

const ROWS: Row[] = [
  { key: 'RUNNER_KEY', removed: true },
  { key: 'DATABASE_URL', removed: true },
  { key: 'PORT', removed: true },
  { key: 'BOARD_URL', removed: true },
  { key: 'BOARD_HOME', removed: true },
  { key: 'BOARD_RUN_TOKEN', removed: true },
  { key: 'BOARD', removed: false },
  { key: 'PATH', removed: false },
  { key: 'HOME', removed: false },
  { key: 'SMOKE_REPO_PATH', removed: false },
  { key: 'GITHUB_TOKEN', removed: false },
  { key: 'DATABASE_URL_EXTRA', removed: false },
  { key: 'npm_config_registry', removed: true },
  { key: 'npm_package_json', removed: true },
  { key: 'npm_lifecycle_event', removed: true },
  { key: 'npm_execpath', removed: true },
  { key: 'npm_node_execpath', removed: true },
  { key: 'npm_command', removed: true },
  { key: 'INIT_CWD', removed: true },
  { key: 'NPM_TOKEN', removed: false },
  { key: 'NPM_CONFIG_REGISTRY', removed: false },
  { key: 'Npm_x', removed: false },
]

interface PathRow {
  name: string
  lifecycle: boolean
  path: string
  expected: string
}

const NPM_PATH =
  '/b/runner/node_modules/.bin:/b/node_modules/.bin:/node_modules/.bin:/n/lib/node-gyp-bin:/usr/bin:/o/proj/node_modules/.bin:/usr/bin'

const PATH_ROWS: PathRow[] = [
  {
    name: 'strips the npm entries when npm_lifecycle_event is set',
    lifecycle: true,
    path: NPM_PATH,
    expected: '/usr/bin:/o/proj/node_modules/.bin:/usr/bin',
  },
  {
    name: 'keeps PATH without npm_lifecycle_event',
    lifecycle: false,
    path: NPM_PATH,
    expected: NPM_PATH,
  },
  {
    name: 'keeps PATH when the first entry is not a .bin',
    lifecycle: true,
    path: '/usr/bin:/n/lib/node-gyp-bin:/b/node_modules/.bin',
    expected: '/usr/bin:/n/lib/node-gyp-bin:/b/node_modules/.bin',
  },
]

describe('childEnv', () => {
  it.each(ROWS)('$key: removed is $removed', ({ key, removed }) => {
    const result = childEnv({ [key]: 'value' })
    if (removed) expect(result).not.toHaveProperty(key)
    else expect(result[key]).toBe('value')
  })

  it.each(PATH_ROWS)('PATH $name', ({ lifecycle, path, expected }) => {
    const input: NodeJS.ProcessEnv = lifecycle
      ? { npm_lifecycle_event: 'daemon', PATH: path }
      : { PATH: path }
    expect(childEnv(input).PATH).toBe(expected)
  })

  it('returns a new object and leaves its input alone', () => {
    const input = { RUNNER_KEY: 'k', PATH: '/bin' }
    const result = childEnv(input)
    expect(result).not.toBe(input)
    expect(input).toEqual({ RUNNER_KEY: 'k', PATH: '/bin' })
  })
})
