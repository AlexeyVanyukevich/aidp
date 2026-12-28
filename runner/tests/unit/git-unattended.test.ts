import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IsolatedGit } from '../../src/clone.js'
import type { Exec } from '../../src/exec.js'
import { Git, GitError } from '../../src/git.js'

const ORIGIN = 'https://github.com/acme/thing.git'
const DIR = '/work/run'
const NO_PROMPT = ['core.askPass=', 'credential.interactive=false']
const AS_ACME = 'credential.https://github.com.username=acme'

interface Call {
  args: string[]
  options: NonNullable<Parameters<Exec>[2]>
}

interface World {
  url?: string
  /** The name git's configuration has for the URL, if any. */
  configured?: string
  /** What every command against origin fails with. */
  failing?: string
  /** `git remote get-url` fails, as with no `origin`. */
  noRemote?: boolean
  /** The password the account lookup finds under `acme`. */
  held?: string
}

/** The subcommand and what follows it: the `-c` settings and `-C <dir>` taken off. */
function subcommand(args: string[]): string[] {
  let rest = args
  while (rest[0] === '-c' || rest[0] === '-C') rest = rest.slice(2)
  return rest
}

function reaches(args: string[]): boolean {
  const [name, ...rest] = subcommand(args)
  if (name === 'clone') return true
  return ['fetch', 'push', 'ls-remote'].includes(name ?? '') && rest.includes('origin')
}

/** A recording exec that answers every command, and the two kinds of `Git` over it. */
function world(given: World = {}) {
  const url = given.url ?? ORIGIN
  const calls: Call[] = []
  const exec: Exec = async (_cmd, args, options = {}) => {
    calls.push({ args, options })
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
    const no = (code = 1, stderr = '') => ({ code, stdout: '', stderr })
    const [name, ...rest] = subcommand(args)
    if (reaches(args)) return given.failing === undefined ? ok() : no(128, `${given.failing}\n`)
    if (name === 'remote' && rest[0] === 'get-url')
      return given.noRemote === true ? no(2, 'error: No such remote') : ok(`${url}\n`)
    if (name === 'ls-remote') return ok(`${rest.at(-1)}\n`)
    if (name === 'config' && rest[0] === '--get-urlmatch')
      return given.configured === undefined ? no() : ok(`${given.configured}\n`)
    if (name === 'rev-parse' && rest[0] === '--git-dir') return no(128, 'not a git repository')
    return ok('abc\n')
  }
  const git = new Git(exec, null, undefined, 'https://github.com', {
    env: {},
    credential: async () => null,
    account: async () => given.held ?? null,
  })
  const home = mkdtempSync(join(tmpdir(), 'unattended-'))
  const project = { key: 'PAY', repo_path: join(home, 'project'), github_repo: 'acme/thing' }
  const isolated = new IsolatedGit(git, {
    home,
    worktree: join(home, 'run'),
    project,
    links: [],
  })
  return { calls, git, isolated, home, project }
}

type Setup = ReturnType<typeof world>

const caught = async (step: Promise<unknown>): Promise<GitError> => {
  const error = await step.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(GitError)
  return error as GitError
}

const kept = (w: Setup) => ({
  repo_path: join(w.home, 'kept'),
  repo_kept: true,
  github_repo: 'acme/thing',
})

const METHODS: [string, (w: Setup) => Promise<unknown>][] = [
  ['ensureClone', (w) => w.git.ensureClone(kept(w))],
  ['fetchBase', (w) => w.git.fetchBase(DIR, 'main')],
  ['fetchBranch', (w) => w.git.fetchBranch(DIR, 'b')],
  ['prepareWorktree', (w) => w.git.prepareWorktree(DIR, 'main', 'b', join(w.home, 'wt'))],
  ['prepareContinuingWorktree', (w) => w.git.prepareContinuingWorktree(DIR, 'b', 'wt')],
  ['startRepository', (w) => w.git.startRepository(DIR, 'main')],
  ['freeBranchName', (w) => w.git.freeBranchName(DIR, 'b')],
  ['push', (w) => w.git.push(DIR, 'b')],
  ['pushTo', (w) => w.git.pushTo(DIR, 'b', 'c')],
  ['pushLeased', (w) => w.git.pushLeased(DIR, 'b', 'abc')],
  ['isolated ensureClone', (w) => w.isolated.ensureClone(w.project)],
  ['isolated fetchBase', (w) => w.isolated.fetchBase(w.project.repo_path, 'main')],
  [
    'isolated prepareContinuingWorktree',
    (w) => w.isolated.prepareContinuingWorktree(w.project.repo_path, 'b', join(w.home, 'run')),
  ],
]

describe('the runner’s commands against origin', () => {
  it.each(METHODS)('%s runs them, and no other command, without a prompt', async (_name, call) => {
    const w = world()
    await call(w)

    expect(w.calls.filter((c) => reaches(c.args))).not.toHaveLength(0)
    for (const { args, options } of w.calls) {
      const settings = NO_PROMPT.map((setting) => args.includes(setting))
      expect({ args, settings, unattended: options.unattended === true }).toEqual({
        args,
        settings: NO_PROMPT.map(() => reaches(args)),
        unattended: reaches(args),
      })
    }
  })

  it('clones and fetches a new mirror under the owner’s account', async () => {
    const w = world({ held: 'pw' })
    await w.git.ensureClone(kept(w))
    await w.isolated.ensureClone(w.project)
    await w.isolated.prepareContinuingWorktree(w.project.repo_path, 'b', join(w.home, 'run'))

    const remote = w.calls.filter((c) => reaches(c.args))
    expect(remote.map((c) => subcommand(c.args)[0])).toEqual(['clone', 'clone', 'fetch', 'fetch'])
    for (const { args } of remote) expect(args).toContain(AS_ACME)
  })

  it('puts the password it found in no argument, option or error', async () => {
    const w = world({ held: 's3cret-pw', failing: 'remote: rejected' })
    const error = await caught(w.git.push(DIR, 'b'))

    expect(w.calls.find((c) => reaches(c.args))?.args).toContain(AS_ACME)
    expect(error.command).toBe(`git -C ${DIR} push -u origin b`)
    for (const text of [JSON.stringify(w.calls), error.message, error.command, error.output])
      expect(text).not.toContain('s3cret-pw')
  })

  it('runs the command without an account when origin’s URL cannot be read', async () => {
    const w = world({ held: 'pw', noRemote: true, failing: 'fatal: Authentication failed' })
    const error = await caught(w.git.push(DIR, 'b'))

    expect(w.calls.find((c) => reaches(c.args))?.args).not.toContain(AS_ACME)
    expect(error.output).toBe('fatal: Authentication failed')
  })
})

const FIRST_SIGN_IN =
  'A first sign-in cannot happen inside a run: run the failed command once in a terminal.'
const NAME_IT = 'Name an account that can reach it, then try again:'
const SET = 'config credential.https://github.com.username <account>'
const IN_URL = 'The remote URL names the account: change the URL, then try again.'

const explained = (git: string, account: string, second = `${NAME_IT} git -C "${DIR}" ${SET}`) =>
  [
    git,
    `git could not sign in to GitHub for acme/thing (account: ${account}).`,
    second,
    FIRST_SIGN_IN,
  ].join('\n')

const DENIED = 'remote: Permission to acme/thing.git denied to someone.'

const SIGN_IN_FAILURES = [
  'fatal: Cannot prompt because user interactivity has been disabled.',
  "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
  'error: unable to get password from user',
  "fatal: could not read Username for 'https://github.com': No such device",
  "fatal: could not read Password for 'https://a@github.com': No such device",
  "fatal: Authentication failed for 'https://github.com/acme/thing.git/'",
  'remote: Invalid username or password.',
  DENIED,
  'fatal: The requested URL returned error: 401',
  'fatal: The requested URL returned error: 403',
  'remote: Repository not found.',
  'remote: Write access to repository not granted.',
  'FATAL: AUTHENTICATION FAILED',
]

interface Explains extends World {
  name: string
  step?: (w: Setup) => Promise<unknown>
  output: string
}

const EXPLAINED: Explains[] = [
  ...SIGN_IN_FAILURES.map((failing) => ({
    name: failing,
    failing,
    output: explained(failing, 'none named'),
  })),
  {
    name: 'the account the runner passed',
    held: 'pw',
    failing: DENIED,
    output: explained(DENIED, 'acme'),
  },
  {
    name: 'the account the configuration names',
    configured: 'cfg',
    failing: DENIED,
    output: explained(DENIED, 'cfg'),
  },
  {
    name: 'the account the URL names',
    url: 'https://other@github.com/acme/thing',
    failing: DENIED,
    output: explained(DENIED, 'other', IN_URL),
  },
  {
    name: 'a URL with a token as its password',
    url: 'https://u:tok-123@github.com/acme/thing.git',
    failing: DENIED,
    output: explained(DENIED, 'u', IN_URL),
  },
  {
    name: 'a URL with a token as its user',
    url: 'https://ghp_tok123@github.com/acme/thing/',
    failing: DENIED,
    output: explained(DENIED, 'none named', IN_URL),
  },
  {
    name: 'a fetch of the base',
    step: (w) => w.git.fetchBase(DIR, 'main'),
    failing: DENIED,
    output: explained(DENIED, 'none named'),
  },
  {
    name: 'a fetch of a branch',
    step: (w) => w.git.fetchBranch(DIR, 'b'),
    failing: DENIED,
    output: explained(DENIED, 'none named'),
  },
  {
    name: 'a listing of origin’s branches',
    step: (w) => w.git.freeBranchName(DIR, 'b'),
    failing: DENIED,
    output: explained(DENIED, 'none named'),
  },
  ...[
    ' ! [rejected]        b -> b (non-fast-forward)',
    "fatal: unable to access 'https://github.com/acme/thing.git/': Could not resolve host: github.com",
  ].map((failing) => ({ name: `unchanged: ${failing}`, failing, output: failing.trim() })),
  {
    name: 'unchanged: another host',
    url: 'https://example.com/acme/thing.git',
    failing: 'fatal: Authentication failed',
    output: 'fatal: Authentication failed',
  },
]

describe('a sign-in failure', () => {
  it.each(EXPLAINED)('$name', async ({ name: _name, step, output, ...given }) => {
    const w = world(given)
    const error = await caught(step === undefined ? w.git.push(DIR, 'b') : step(w))

    expect(error.output).toBe(output)
    expect(error.output).not.toMatch(/tok-?123/)
  })

  const GLOBAL: [string, (w: Setup) => Promise<unknown>][] = [
    ['a push of an isolated run', (w) => w.isolated.push(DIR, 'b')],
    ['the mirror clone of an isolated run', (w) => w.isolated.ensureClone(w.project)],
    ['a clone not yet made', (w) => w.git.ensureClone(kept(w))],
  ]

  it.each(GLOBAL)('names the global setting for %s', async (_name, step) => {
    const error = await caught(step(world({ failing: DENIED })))

    expect(error.output).toBe(
      explained(
        DENIED,
        'none named',
        `${NAME_IT} git config --global credential.https://github.com.username <account>`,
      ),
    )
  })
})
