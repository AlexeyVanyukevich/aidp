import { machineCommandEnv } from '../../src/test-command.js'
import { describe, expect, it } from 'vitest'
import { childEnv } from '../../src/child-env.js'
import {
  accountEnv,
  ISOLATED_NEEDS_ACCOUNT_TEXT,
  SIGN_IN_COMMAND,
  signInOf,
  unavailableText,
  unknownText,
  unsetText,
  type SignInAnswer,
  type SignInSource,
} from '../../src/claude-env.js'
import { StartFailure } from '../../src/phases/process.js'

const TOKEN = 'account-token'

interface EnvRow {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
}
const ROWS: EnvRow[] = [
  {
    platform: 'linux',
    env: {
      ANTHROPIC_API_KEY: 'k',
      anthropic_auth_token: 't',
      CLAUDE_CODE_OAUTH_TOKEN: 'inherited',
      PATH: '/usr/bin',
      BOARD_X: 'x',
    },
  },
  {
    platform: 'win32',
    env: {
      ANTHROPIC_API_KEY: 'k',
      anthropic_auth_token: 't',
      Claude_Code_Oauth_Token: 'inherited',
      Path: 'C:\\bin',
      BOARD_X: 'x',
    },
  },
]

describe('accountEnv (AC7)', () => {
  it.each(ROWS)('holds the token and none of the credentials on $platform', ({ platform, env }) => {
    const result = accountEnv(env, TOKEN, { platform })
    const names = Object.keys(result).map((name) => name.toUpperCase())
    expect(result.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN)
    expect(names).toContain('PATH')
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'BOARD_X'])
      expect(names).not.toContain(name)
    expect(Object.values(result)).not.toContain('inherited')
    expect(Object.values(result)).not.toContain('k')
    // Only one spelling of the token's name is left.
    expect(names.filter((name) => name === 'CLAUDE_CODE_OAUTH_TOKEN')).toHaveLength(1)
  })

  it('leaves the machine environment as it was', () => {
    const env = { ...ROWS[0]!.env }
    accountEnv(env, TOKEN, { platform: 'linux' })
    expect(env).toEqual(ROWS[0]!.env)
  })

  it('has the machine environment equal childEnv of the same input', () => {
    expect(childEnv(ROWS[0]!.env, { platform: 'linux' })).toHaveProperty('ANTHROPIC_API_KEY', 'k')
  })
})

const source = (over: {
  accounts: boolean | undefined
  answer?: SignInAnswer
  fails?: boolean
}): SignInSource => ({
  claudeAccounts: async () => over.accounts,
  claudeSignIn: async () => {
    if (over.fails === true) throw new Error('board said: secret-body')
    return over.answer ?? { approach: 'machine' }
  },
})

interface DecisionRow {
  name: string
  source: SignInSource
  project: string | null
  isolated: boolean
  expected: { account: string; token?: string } | string
}
const DECISIONS: DecisionRow[] = [
  {
    name: 'an account',
    source: source({
      accounts: true,
      answer: { approach: 'account', account: 'Work', token: TOKEN },
    }),
    project: 'PAY',
    isolated: false,
    expected: { account: 'Work', token: TOKEN },
  },
  {
    name: 'the machine',
    source: source({ accounts: true, answer: { approach: 'machine' } }),
    project: 'PAY',
    isolated: false,
    expected: { account: 'machine' },
  },
  {
    name: 'a hosted board',
    source: source({ accounts: false }),
    project: 'PAY',
    isolated: true,
    expected: { account: 'machine' },
  },
  {
    name: 'nothing chosen',
    source: source({ accounts: true, answer: { approach: 'unset' } }),
    project: 'PAY',
    isolated: false,
    expected: unsetText('PAY'),
  },
  {
    name: 'an unreadable token',
    source: source({
      accounts: true,
      answer: { approach: 'unavailable', account: 'Work', reason: 'undecryptable' },
    }),
    project: 'PAY',
    isolated: false,
    expected: unavailableText('Work', 'undecryptable'),
  },
  {
    name: 'a failed sign-in call',
    source: source({ accounts: true, fails: true }),
    project: 'PAY',
    isolated: false,
    expected: unknownText('PAY'),
  },
  {
    name: 'no answer ever read (AC10)',
    source: source({ accounts: undefined }),
    project: 'PAY',
    isolated: false,
    expected: unknownText('PAY'),
  },
  {
    name: 'the machine in an isolated run',
    source: source({ accounts: true, answer: { approach: 'machine' } }),
    project: 'PAY',
    isolated: true,
    expected: ISOLATED_NEEDS_ACCOUNT_TEXT,
  },
]

describe('signInOf (AC9, AC10)', () => {
  it.each(DECISIONS)('settles $name', async (row) => {
    const decide = signInOf(row.source)
    if (typeof row.expected !== 'string') {
      expect(await decide({ project: row.project, isolated: row.isolated })).toEqual(row.expected)
      return
    }
    const failure = await decide({ project: row.project, isolated: row.isolated }).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(StartFailure)
    expect(failure).toMatchObject({ command: SIGN_IN_COMMAND, output: row.expected })
    expect(String((failure as StartFailure).output)).not.toContain('secret-body')
  })
})

describe('the environment of a setup or test command on the machine', () => {
  it.each(['CLAUDE_CODE_OAUTH_TOKEN', 'claude_code_oauth_token'])(
    'has no %s, from the runner or from the extra names',
    (name) => {
      const env = machineCommandEnv(
        { PATH: '/bin', [name]: 'runner-token', ANTHROPIC_API_KEY: 'key' },
        { [name]: 'extra-token', NPM_TOKEN: 'npm' },
      )
      expect(Object.keys(env).map((n) => n.toUpperCase())).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
      expect(env.NPM_TOKEN).toBe('npm')
      expect(env.ANTHROPIC_API_KEY).toBe('key')
    },
  )
})
