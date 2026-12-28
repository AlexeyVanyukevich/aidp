import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { loadRunnerConfig } from '../../src/config.js'
import { Daemon } from '../../src/daemon.js'
import {
  gitAccountLookup,
  gitCredentialLookup,
  githubSource,
  type CredentialRun,
} from '../../src/git-token.js'

const PARENT = {
  PATH: '/usr/bin',
  GIT_ASKPASS: '/editor/askpass',
  SSH_ASKPASS: '/editor/askpass',
  SSH_ASKPASS_REQUIRE: 'force',
  RUNNER_KEY: 'k',
  SECRETS_KEY: 's',
}

interface Row {
  name: string
  env: NodeJS.ProcessEnv
  /** The passwords git holds, by username; '' is the lookup without one. */
  held: Record<string, string>
  gh: string | null
  source: unknown
  /** The usernames git was asked with, in order. */
  asked: string[]
}

const ROWS: Row[] = [
  {
    name: 'BOARD_GITHUB_TOKEN comes first, and git is not asked',
    env: { BOARD_GITHUB_TOKEN: ' from-env ' },
    held: { o: 'from-git' },
    gh: '/bin/gh',
    source: { token: 'from-env' },
    asked: [],
  },
  {
    name: 'a plain GITHUB_TOKEN is not read',
    env: { GITHUB_TOKEN: 'theirs' },
    held: {},
    gh: null,
    source: null,
    asked: ['o', ''],
  },
  {
    name: 'git’s credential for the owner',
    env: {},
    held: { o: 'from-git', '': 'other' },
    gh: '/bin/gh',
    source: { token: 'from-git' },
    asked: ['o'],
  },
  {
    name: 'git’s credential without a username, when the owner has none',
    env: {},
    held: { '': 'other' },
    gh: '/bin/gh',
    source: { token: 'other' },
    asked: ['o', ''],
  },
  {
    name: 'gh found at start, when there is no token',
    env: { BOARD_GITHUB_TOKEN: '  ' },
    held: {},
    gh: '/bin/gh',
    source: { gh: '/bin/gh' },
    asked: ['o', ''],
  },
]

interface Asked {
  args: string[]
  input: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}

function lookup(held: Record<string, string>) {
  const asked: Asked[] = []
  const run: CredentialRun = async (args, options) => {
    asked.push({ args, ...options })
    const password = held[/^username=(.*)$/m.exec(options.input)?.[1] ?? '']
    return password === undefined
      ? { code: 128, stdout: '' }
      : { code: 0, stdout: `protocol=https\npassword=${password}\n` }
  }
  return { asked, credential: gitCredentialLookup({ env: PARENT, run }) }
}

describe('the runner’s way to GitHub', () => {
  it.each(ROWS)('$name', async ({ env, held, gh, source, asked: expected }) => {
    const { asked, credential } = lookup(held)
    expect(await githubSource('o/p', { env, credential, gh })).toEqual(source)
    expect(asked.map((a) => /^username=(.*)$/m.exec(a.input)?.[1] ?? '')).toEqual(expected)
  })

  it('asks git without ever waiting for a person', async () => {
    const { asked, credential } = lookup({ o: 'x' })
    await credential('o')
    const [call] = asked
    expect(call?.args).toEqual([
      '-c',
      'core.askPass=',
      '-c',
      'credential.interactive=false',
      'credential',
      'fill',
    ])
    expect(call?.input).toBe('protocol=https\nhost=github.com\nusername=o\n\n')
    expect(call?.timeoutMs).toBe(10_000)
    expect(call?.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
    for (const name of [
      'GIT_ASKPASS',
      'SSH_ASKPASS',
      'SSH_ASKPASS_REQUIRE',
      'RUNNER_KEY',
      'SECRETS_KEY',
    ])
      expect(call?.env).not.toHaveProperty(name)
  })

  it('takes a lookup that timed out as no credential', async () => {
    const credential = gitCredentialLookup({
      env: PARENT,
      run: () => Promise.reject(new Error('timed out')),
    })
    expect(await credential('o')).toBeNull()
  })

  it.each([
    { name: 'under the owner', held: { acme: 'pw', '': 'other' }, answer: 'pw' },
    { name: 'only without a username', held: { '': 'other' }, answer: null },
  ])('asks for the account check once, under the owner only: $name', async ({ held, answer }) => {
    const asked: Asked[] = []
    const lookupRun: CredentialRun = async (args, options) => {
      asked.push({ args, ...options })
      const password = (held as Record<string, string>)[
        /^username=(.*)$/m.exec(options.input)?.[1] ?? ''
      ]
      return password === undefined
        ? { code: 128, stdout: '' }
        : { code: 0, stdout: `password=${password}\n` }
    }
    expect(await gitAccountLookup({ env: PARENT, run: lookupRun })('acme')).toBe(answer)
    expect(asked).toHaveLength(1)
    const [call] = asked
    expect(call?.input).toBe('protocol=https\nhost=github.com\nusername=acme\n\n')
    expect(call?.args).toEqual([
      '-c',
      'core.askPass=',
      '-c',
      'credential.interactive=false',
      'credential',
      'fill',
    ])
    expect(call?.timeoutMs).toBe(10_000)
    expect(call?.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
    for (const name of ['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'RUNNER_KEY'])
      expect(call?.env).not.toHaveProperty(name)
  })

  it('takes an account check that timed out as no account', async () => {
    let calls = 0
    const account = gitAccountLookup({
      env: PARENT,
      run: () => {
        calls++
        return Promise.reject(new Error('timed out'))
      },
    })
    expect(await account('acme')).toBeNull()
    expect(calls).toBe(1)
  })

  it('is what a daemon uses when a test injects its environment and lookup', async () => {
    const asked: string[] = []
    const daemon = new Daemon(loadRunnerConfig({ RUNNER_KEY: 'r'.repeat(40) }), {
      env: {},
      credential: async (owner) => {
        asked.push(owner)
        return null
      },
    })
    expect(await daemon['git'].opensPullRequests('o/p')).toBe(false)
    expect(asked).toEqual(['o'])
  })

  it('is never handed a token by the board: no claim or event has a field for one', () => {
    const contract = readFileSync(new URL('../../src/contract.ts', import.meta.url), 'utf8')
    expect(contract).not.toMatch(/token\??:/i)
  })
})
