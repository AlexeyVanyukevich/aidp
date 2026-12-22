import { randomBytes } from 'node:crypto'
import type { Kysely } from 'kysely'
import { describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app.js'
import type { Database } from '../../src/db/schema.js'
import { createGithubClient } from '../../src/modules/github/client.js'
import { gitCredentialLookup } from '../../src/modules/github/credential.js'
import { createGithub } from '../../src/modules/github/resolver.js'
import { encryptSecret } from '../../src/modules/github/secrets.js'
import type { Bus } from '../../src/shared/bus.js'
import { testConfig } from '../integration/helpers.js'

const KEY = randomBytes(32)
const PARENT = {
  PATH: '/usr/bin',
  GIT_ASKPASS: 'editor',
  SSH_ASKPASS: 'editor',
  SSH_ASKPASS_REQUIRE: 'force',
  SECRETS_KEY: 'do-not-pass',
}

interface Asked {
  args: string[]
  input: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}

interface Row {
  name: string
  mode: 'local' | 'hosted'
  saved: string | null
  /** The password git holds for the username asked, `''` for a lookup without one. */
  held: Record<string, string>
  gh: boolean
  /** The token sent to GitHub, `gh` for the fallback, or null for the failure. */
  uses: string | null
  /** The usernames git was asked with, in order. */
  asked: string[]
}
const ROWS: Row[] = [
  {
    name: 'a saved token wins in local mode',
    mode: 'local',
    saved: 'saved',
    held: { o: 'held' },
    gh: true,
    uses: 'saved',
    asked: [],
  },
  {
    name: 'a saved token wins in hosted mode',
    mode: 'hosted',
    saved: 'saved',
    held: { o: 'held' },
    gh: true,
    uses: 'saved',
    asked: [],
  },
  {
    name: "the owner's credential is asked first",
    mode: 'local',
    saved: null,
    held: { o: 'owned', '': 'any' },
    gh: true,
    uses: 'owned',
    asked: ['o'],
  },
  {
    name: 'then one without a username',
    mode: 'local',
    saved: null,
    held: { '': 'any' },
    gh: true,
    uses: 'any',
    asked: ['o', ''],
  },
  {
    name: 'hosted never asks git or gh',
    mode: 'hosted',
    saved: null,
    held: { o: 'held' },
    gh: true,
    uses: null,
    asked: [],
  },
  {
    name: 'no token and a gh uses gh',
    mode: 'local',
    saved: null,
    held: {},
    gh: true,
    uses: 'gh',
    asked: ['o', ''],
  },
  {
    name: 'no token and no gh fails',
    mode: 'local',
    saved: null,
    held: {},
    gh: false,
    uses: null,
    asked: ['o', ''],
  },
]

function world(row: Pick<Row, 'mode' | 'saved' | 'held' | 'gh'>) {
  const asked: Asked[] = []
  const used: string[] = []
  const credential = gitCredentialLookup({
    env: PARENT,
    run: async (args: string[], options: Omit<Asked, 'args'>) => {
      asked.push({ args, ...options })
      const name = /^username=(.*)$/m.exec(options.input)?.[1] ?? ''
      const password = row.held[name]
      return password === undefined
        ? { code: 128, stdout: '' }
        : { code: 0, stdout: `protocol=https\npassword=${password}\n` }
    },
  })
  const github = createGithub({
    authMode: row.mode,
    secretsKey: KEY,
    credential,
    log: { warn: () => undefined },
    client: createGithubClient({
      baseUrl: 'http://github.test',
      fetch: async (_url: string, init: RequestInit) => {
        const sent = new Headers(init.headers).get('authorization') ?? ''
        used.push(sent.replace('Bearer ', ''))
        return new Response(JSON.stringify({ state: 'open', head: {} }))
      },
    }),
    gh: row.gh
      ? async () => {
          used.push('gh')
          return { code: 0, stdout: '{"state":"OPEN"}', stderr: '' }
        }
      : null,
  })
  const project = {
    github_repo: 'o/p',
    github_token_enc: row.saved === null ? null : encryptSecret(row.saved, KEY),
  }
  return { pulls: github.forRepository(project), asked, used }
}

describe('the token of a project', () => {
  it.each(ROWS)('$name', async (row) => {
    const { pulls, asked, used } = world(row)
    if (row.uses === null) {
      await expect(pulls.state(7)).rejects.toMatchObject({
        code: 'gh_failed',
        details: { stderr: expect.stringContaining('no GitHub token') },
      })
      expect(used).toEqual([])
    } else {
      expect(await pulls.state(7)).toBe('OPEN')
      expect(used).toEqual([row.uses])
    }
    expect(asked.map((a) => /^username=(.*)$/m.exec(a.input)?.[1] ?? '')).toEqual(row.asked)
  })

  it.each([
    { mode: 'local' as const, offersThisMachine: true },
    // A hosted board never uses the machine's own, so it must not send anyone to set one up.
    { mode: 'hosted' as const, offersThisMachine: false },
  ])('says how to give a $mode board a token', async ({ mode, offersThisMachine }) => {
    const { pulls } = world({ mode, saved: null, held: {}, gh: false })
    const error = (await pulls.state(7).catch((e: unknown) => e)) as { details: { stderr: string } }
    expect(error.details.stderr).toContain('save one in its settings')
    expect(/git credential|\bgh\b/.test(error.details.stderr)).toBe(offersThisMachine)
  })

  it('asks git without ever waiting for a person', async () => {
    const { pulls, asked } = world({ mode: 'local', saved: null, held: { o: 'x' }, gh: false })
    await pulls.state(7)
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
    for (const name of ['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'SECRETS_KEY'])
      expect(call?.env).not.toHaveProperty(name)
  })

  it('takes a lookup that timed out as no credential', async () => {
    const lookup = gitCredentialLookup({
      env: PARENT,
      run: () => Promise.reject(new Error('timed out')),
    })
    expect(await lookup('o')).toBeNull()
  })

  it('is what the app uses when a test injects its lookup and fetch', async () => {
    const asked: string[] = []
    const sent: (string | null)[] = []
    // A saved token is not asked for, so neither the database nor the bus is reached.
    const app = await buildApp({
      config: testConfig(),
      db: {} as Kysely<Database>,
      bus: {} as Bus,
      gh: null,
      credential: async (owner) => {
        asked.push(owner)
        return 'injected'
      },
      githubFetch: async (_url, init) => {
        sent.push(new Headers(init.headers).get('authorization'))
        return new Response(JSON.stringify({ state: 'open', head: {} }))
      },
    })
    try {
      const pulls = app.github.forRepository({ github_repo: 'o/p', github_token_enc: null })
      expect(await pulls.state(7)).toBe('OPEN')
      expect(asked).toEqual(['o'])
      expect(sent).toEqual(['Bearer injected'])
    } finally {
      await app.close()
    }
  })
})
