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
  { key: 'SECRETS_KEY', removed: true },
  { key: 'BOARD_URL', removed: true },
  { key: 'BOARD_HOME', removed: true },
  { key: 'BOARD_RUN_TOKEN', removed: true },
  { key: 'BOARD', removed: false },
  { key: 'PATH', removed: false },
  { key: 'HOME', removed: false },
  { key: 'SMOKE_REPO_PATH', removed: false },
  { key: 'GITHUB_TOKEN', removed: false },
  { key: 'BOARD_GITHUB_TOKEN', removed: true },
  { key: 'DATABASE_URL_EXTRA', removed: false },
  { key: 'npm_config_registry', removed: true },
  { key: 'npm_package_json', removed: true },
  { key: 'npm_lifecycle_event', removed: true },
  { key: 'npm_execpath', removed: true },
  { key: 'npm_node_execpath', removed: true },
  { key: 'npm_command', removed: true },
  { key: 'INIT_CWD', removed: true },
  // npm sets only lowercase names: an uppercase one is the owner's, a registry token among them.
  { key: 'NPM_TOKEN', removed: false },
  { key: 'NPM_CONFIG_REGISTRY', removed: false },
  { key: 'Npm_x', removed: false },
]

interface PathRow {
  name: string
  platform: NodeJS.Platform
  lifecycle: boolean
  path: string
  expected: string
}

const NPM_PATH =
  '/b/runner/node_modules/.bin:/b/node_modules/.bin:/node_modules/.bin:/n/lib/node-gyp-bin:/usr/bin:/o/proj/node_modules/.bin:/usr/bin'

// The checkout these rows pass is outside every path in them, so only npm's entries are at stake.
const PATH_ROWS: PathRow[] = [
  {
    name: 'strips the npm entries when npm_lifecycle_event is set',
    platform: 'linux',
    lifecycle: true,
    path: NPM_PATH,
    expected: '/usr/bin:/o/proj/node_modules/.bin:/usr/bin',
  },
  {
    name: 'keeps PATH without npm_lifecycle_event',
    platform: 'linux',
    lifecycle: false,
    path: NPM_PATH,
    expected: NPM_PATH,
  },
  {
    name: 'keeps PATH when the first entry is not a .bin',
    platform: 'linux',
    lifecycle: true,
    path: '/usr/bin:/n/lib/node-gyp-bin:/b/node_modules/.bin',
    expected: '/usr/bin:/n/lib/node-gyp-bin:/b/node_modules/.bin',
  },
  {
    name: 'strips the npm entries on Windows, with ; and backslashes',
    platform: 'win32',
    lifecycle: true,
    path: 'D:\\b\\runner\\node_modules\\.bin;D:\\b\\node_modules\\.bin;D:\\node_modules\\.bin;C:\\npm\\node_modules\\@npmcli\\run-script\\lib\\node-gyp-bin;C:\\Windows;D:\\o\\node_modules\\.bin',
    expected: 'C:\\Windows;D:\\o\\node_modules\\.bin',
  },
]

describe('childEnv', () => {
  it.each(ROWS)('$key: removed is $removed', ({ key, removed }) => {
    const result = childEnv({ [key]: 'value' })
    if (removed) expect(result).not.toHaveProperty(key)
    else expect(result[key]).toBe('value')
  })

  it.each(PATH_ROWS)('PATH $name', ({ platform, lifecycle, path, expected }) => {
    const input: NodeJS.ProcessEnv = lifecycle
      ? { npm_lifecycle_event: 'daemon', PATH: path }
      : { PATH: path }
    expect(
      childEnv(input, { platform, checkout: platform === 'win32' ? 'E:\\aidp' : '/aidp' }).PATH,
    ).toBe(expected)
  })

  interface EnvRow {
    name: string
    platform: NodeJS.Platform
    checkout: string
    env: NodeJS.ProcessEnv
    /** Variables the child must have, with these values. */
    has?: NodeJS.ProcessEnv
    /** Variables the child must not have. */
    lacks?: string[]
  }
  const ENV_ROWS: EnvRow[] = [
    {
      name: "AC16: PATH entries inside the board's checkout go, the rest keep their order",
      platform: 'linux',
      checkout: '/home/u/aidp',
      env: {
        PATH: '/home/u/aidp/runner/node_modules/.bin:/usr/bin:/home/u/aidp/node_modules/.bin:/home/u/aidp-other/bin:/bin',
      },
      has: { PATH: '/usr/bin:/home/u/aidp-other/bin:/bin' },
    },
    {
      name: 'AC16: on Windows the variable spelt Path, with ; separators and any case',
      platform: 'win32',
      checkout: 'D:\\source\\repos\\aidp',
      env: {
        Path: 'd:\\source\\repos\\aidp\\node_modules\\.bin;C:\\Windows;D:\\Source\\Repos\\AIDP\\runner\\node_modules\\.bin;C:\\Git\\cmd',
      },
      has: { Path: 'C:\\Windows;C:\\Git\\cmd' },
      lacks: ['PATH'],
    },
    {
      name: "AC16: npm's lowercase variables go; an uppercase NPM_ one is the owner's and stays",
      platform: 'linux',
      checkout: '/home/u/aidp',
      env: { npm_config_cache: 'c', npm_lifecycle_event: 'daemon', NPM_X: 'x', HOME: '/home/u' },
      has: { HOME: '/home/u', NPM_X: 'x' },
      lacks: ['npm_config_cache', 'npm_lifecycle_event'],
    },
    {
      name: 'AC16: git gets long paths on Windows when the owner set no GIT_CONFIG_COUNT',
      platform: 'win32',
      checkout: 'D:\\aidp',
      env: {},
      has: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.longpaths',
        GIT_CONFIG_VALUE_0: 'true',
      },
    },
    {
      name: "AC16: long paths are added after the owner's own GIT_CONFIG entries",
      platform: 'win32',
      checkout: 'D:\\aidp',
      env: {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'Owner',
        GIT_CONFIG_KEY_1: 'color.ui',
        GIT_CONFIG_VALUE_1: 'never',
      },
      has: {
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'Owner',
        GIT_CONFIG_KEY_1: 'color.ui',
        GIT_CONFIG_VALUE_1: 'never',
        GIT_CONFIG_KEY_2: 'core.longpaths',
        GIT_CONFIG_VALUE_2: 'true',
      },
    },
    {
      name: 'git config is left alone on macOS and Ubuntu',
      platform: 'darwin',
      checkout: '/Users/u/aidp',
      env: {},
      lacks: ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0'],
    },
  ]

  it.each(ENV_ROWS)('$name', ({ platform, checkout, env, has, lacks }) => {
    const result = childEnv(env, { platform, checkout })
    for (const [key, value] of Object.entries(has ?? {})) expect(result[key]).toBe(value)
    for (const key of lacks ?? []) expect(result).not.toHaveProperty(key)
  })

  it('returns a new object and leaves its input alone', () => {
    const input = { RUNNER_KEY: 'k', PATH: '/bin' }
    const result = childEnv(input)
    expect(result).not.toBe(input)
    expect(input).toEqual({ RUNNER_KEY: 'k', PATH: '/bin' })
  })
})
