import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { endTree, nodeHost } from '@board/platform'
import { test as base, expect } from '@playwright/test'
import pg from 'pg'
import { fakeClaude, fakeGh } from '../../runner/tests/fake/programs.js'
import { testDatabaseName, withDatabase } from '../../server/tests/test-database.js'
import { fakeGithub } from './fake-github.js'
import { fakeProviders, GITHUB_CLIENT_ID, OIDC_CLIENT_ID, providerPublished } from './fake-oidc.js'
import {
  cloneBase,
  DATABASE_URL_VARIABLE,
  fixtureModels,
  freePort,
  isolated,
  labelled,
  published,
  REPO,
  RUNNER_KEY,
  runTool,
  SCRIPT,
  targetRepository,
  waitForHealth,
  WINDOWS,
} from './stack-support.js'

/** The machine every journey server answers for, and the one its project paths are written for. */
const UI_MACHINE_ID = 'ui-machine'

const addPath = (db: pg.Client, projectId: string, repoPath: string) =>
  db.query('insert into project_paths (project_id, machine_id, repo_path) values ($1, $2, $3)', [
    projectId,
    UI_MACHINE_ID,
    repoPath,
  ])

export { expect }

/** What a worker has made and must take away: processes, fake GitHubs, databases, then directories. */
class Cleanup {
  private readonly processes: ChildProcess[] = []
  private readonly fakes: { close(): Promise<void> }[] = []
  private readonly databases: string[] = []
  private readonly directories: string[] = []

  constructor(private readonly adminUrl: string) {}

  adopt(fake: { close(): Promise<void> }): void {
    this.fakes.push(fake)
  }

  directory(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    this.directories.push(dir)
    return dir
  }

  /** Each leads its own process group off Windows, so that `endTree` ends it with all it started. */
  start(label: string, file: string, args: string[], env: NodeJS.ProcessEnv): void {
    this.processes.push(
      labelled(spawn(file, args, { cwd: REPO, env, detached: !WINDOWS, windowsHide: true }), label),
    )
  }

  /** A fake GitHub of the stack's own; its address. */
  async github(): Promise<string> {
    const fake = await fakeGithub()
    this.fakes.push(fake)
    return fake.url
  }

  /** A database on the run's PostgreSQL, settings as the container's, dropped by `run`. */
  async database(): Promise<string> {
    const name = testDatabaseName()
    this.databases.push(name)
    const admin = new pg.Client({ connectionString: this.adminUrl })
    await admin.connect()
    try {
      await admin.query(`create database "${name}" template template0 encoding 'UTF8' locale 'C'`)
    } finally {
      await admin.end()
    }
    return withDatabase(this.adminUrl, name)
  }

  /** The processes end before the databases they hold are dropped. */
  async run(): Promise<void> {
    await Promise.all(
      this.processes.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
        await endTree(child.pid, { platform: process.platform, host: nodeHost, graceMs: 5_000 })
      }),
    )
    await Promise.all(this.fakes.map((fake) => fake.close()))
    if (this.databases.length > 0) {
      const admin = new pg.Client({ connectionString: this.adminUrl })
      await admin.connect()
      try {
        for (const name of this.databases)
          await admin.query(`drop database if exists "${name}" with (force)`)
      } finally {
        await admin.end()
      }
    }
    for (const dir of this.directories) rmSync(dir, { recursive: true, force: true })
  }
}

function adminUrl(): string {
  const url = process.env[DATABASE_URL_VARIABLE]
  if (url === undefined)
    throw new Error(`${DATABASE_URL_VARIABLE} is not set: the global setup did not run`)
  return url
}

/** Runs `start`; when it throws, takes away what it made before rethrowing. */
async function started(cleanup: Cleanup, start: () => Promise<void>): Promise<void> {
  try {
    await start()
  } catch (error) {
    await cleanup.run().catch(() => undefined)
    throw error
  }
}

async function migrate(env: NodeJS.ProcessEnv): Promise<void> {
  const done = await runTool('npx', ['tsx', 'server/src/db/migrate.ts'], env)
  if (done.status !== 0) throw new Error(`Migrations failed:\n${done.stdout}\n${done.stderr}`)
}

/** What a server needs to save a project's token and check it, with the fake GitHub at `url`. */
const githubSettings = (url: string) => ({
  GITHUB_API_URL: url,
  SECRETS_KEY: Buffer.alloc(32, 1).toString('base64'),
})

const serverArgs = ['--import', 'tsx', 'server/src/server.ts']

async function startStack(cleanup: Cleanup): Promise<void> {
  const index = process.env.TEST_PARALLEL_INDEX ?? '0'
  const worker = process.env.TEST_WORKER_INDEX ?? '0'
  const root = cleanup.directory('board-ui-')
  const port = await freePort()
  const databaseUrl = await cleanup.database()
  const repoPath = targetRepository(root, 'pay')
  const opsPath = targetRepository(root, 'ops')
  const gitCloneBase = cloneBase(root)
  const serverHome = join(root, 'server-home')
  mkdirSync(serverHome)
  const askPath = targetRepository(root, 'ask')
  const flakyPath = targetRepository(root, 'flaky')
  const draftPath = targetRepository(root, 'draft')
  // This remote refuses the first push it receives, so a run blocks on it and resumes.
  const refuseOnce = join(root, 'flaky.git', 'hooks', 'pre-receive')
  writeFileSync(
    refuseOnce,
    '#!/bin/sh\n[ -f pushed-once ] && exit 0\ntouch pushed-once\necho "refused once" >&2\nexit 1\n',
  )
  chmodSync(refuseOnce, 0o755)
  // This one refuses every push, so a run stays Blocked whichever journey reaches it first.
  const stuckPath = targetRepository(root, 'stuck')
  const refuseAll = join(root, 'stuck.git', 'hooks', 'pre-receive')
  writeFileSync(refuseAll, '#!/bin/sh\necho "refused" >&2\nexit 1\n')
  chmodSync(refuseAll, 0o755)
  // The fake claude keeps its call counters beside this file: one per worker.
  const scriptPath = join(root, 'script.json')
  writeFileSync(scriptPath, JSON.stringify(SCRIPT))
  // Each of these journeys saves a token, so each has a project no other journey reads.
  const tokenPath = targetRepository(root, 'tokens')
  const attachPath = targetRepository(root, 'attach')
  const mutePath = targetRepository(root, 'mute')
  const githubURL = await cleanup.github()

  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    MACHINE_ID: UI_MACHINE_ID,
    RUNNER_KEY,
    PORT: String(port),
    LOG_LEVEL: 'warn',
    PR_POLL_MS: '3600000',
    GIT_CLONE_BASE: gitCloneBase,
    BOARD_HOME: serverHome,
    // Names no file, so the server starts no `gh` of the machine's.
    GH_BIN: join(root, 'no-gh'),
    ...githubSettings(githubURL),
  }
  await migrate(env)
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    for (const model of fixtureModels()) {
      await client.query(
        'insert into prices (model, effective_from, input, output, cache_read, cache_write) values ($1, $2, 1, 5, 0.1, 2)',
        [model, '2026-01-01'],
      )
    }
  } finally {
    await client.end()
  }

  cleanup.start('server', process.execPath, serverArgs, isolated(root, env))
  await waitForHealth(port)
  cleanup.start('runner', process.execPath, [join(REPO, 'runner/bin/board-cli.mjs'), 'daemon'], {
    ...isolated(root, process.env),
    GITHUB_API_URL: githubURL,
    RUNNER_KEY,
    BOARD_URL: `http://127.0.0.1:${port}`,
    // Unique among the live workers: a retry's new worker has a new worker index.
    RUNNER_ID: `ui-runner-${index}-${worker}`,
    CLAUDE_BIN: fakeClaude(),
    GH_BIN: fakeGh(),
    BOARD_HOME: join(root, 'home'),
    GIT_CLONE_BASE: gitCloneBase,
    CLAIM_WAIT_MS: '1000',
    HEARTBEAT_MS: '1000',
    // A fake claude that exits without a result blocks its run at once, not after 21 minutes.
    RETRY_WAITS_MS: '200,200,200',
    FAKE_CLAUDE_SCRIPT: scriptPath,
  })

  published.stack = {
    baseURL: `http://127.0.0.1:${port}`,
    repoPath,
    opsPath,
    askPath,
    flakyPath,
    stuckPath,
    draftPath,
    tokenPath,
    attachPath,
    mutePath,
    databaseUrl,
    githubURL,
    keptHome: serverHome,
  }
}

/** The hosted accounts of the runner journeys, each with a project no other journey reads. */
export interface RunnerAccount {
  email: string
  password: string
  /** The key of their project. */
  key: string
}

export const runnerAccounts: Partial<
  Record<'keeper' | 'waiter' | 'boss' | 'leaver' | 'aidp', RunnerAccount>
> = {}

async function startHosted(cleanup: Cleanup): Promise<void> {
  const root = cleanup.directory('board-ui-hosted-')
  const port = await freePort()
  const databaseUrl = await cleanup.database()
  const home = join(root, 'server-home')
  mkdirSync(home)
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    MACHINE_ID: UI_MACHINE_ID,
    RUNNER_KEY,
    PORT: String(port),
    LOG_LEVEL: 'warn',
    PR_POLL_MS: '3600000',
    GIT_CLONE_BASE: join(root, 'clones'),
    BOARD_HOME: home,
    AUTH_MODE: 'hosted',
    ...githubSettings(await cleanup.github()),
  }
  await migrate(env)
  const addUser = async (email: string) => {
    const made = await runTool('npx', ['tsx', 'server/scripts/user-add.ts', email], env)
    const password = /password (\S+)/.exec(made.stdout)?.[1]
    if (made.status !== 0 || password === undefined)
      throw new Error(`user:add failed:\n${made.stdout}\n${made.stderr}`)
    return { email, password }
  }
  const first = await addUser('first@example.com')
  const second = await addUser('second@example.com')
  // A plain member of the hosted project, whose password no journey changes.
  const third = await addUser('third@example.com')
  // The owner of a project of their own, whose password no other journey changes.
  const owner = await addUser('owner4@example.com')
  const accounts = {
    keeper: { ...(await addUser('keeper@example.com')), key: 'RUNX' },
    waiter: { ...(await addUser('waiter@example.com')), key: 'WAITX' },
    boss: { ...(await addUser('boss@example.com')), key: 'MEMX' },
    leaver: { ...(await addUser('leaver@example.com')), key: 'MEMX' },
    // The member of the board's own project (`AIDP`, the default) in the Settings journeys.
    aidp: { ...(await addUser('aidp@example.com')), key: 'AIDP' },
  }
  const key = 'HOSTX'
  const ownerKey = 'INVX'
  const ownerRepo = targetRepository(root, 'invite')
  const hostedRepo = targetRepository(root, 'hosted')
  const db = new pg.Client({ connectionString: databaseUrl })
  await db.connect()
  try {
    const inserted = await db.query<{ id: string }>(
      `insert into projects (key, name, github_repo, base_branch, claude_signin)
       values ($1, 'Hosted project', 'owner/hosted', 'main', 'machine') returning id`,
      [key],
    )
    await addPath(db, inserted.rows[0]!.id, hostedRepo)
    await db.query(
      `insert into project_test_commands (project_id, name, command, is_default)
       values ($1, 'tests', 'npm test', true)`,
      [inserted.rows[0]!.id],
    )
    await db.query(
      `insert into project_members (project_id, user_id, role)
       select $1, id, 'member' from users where email = $2`,
      [inserted.rows[0]!.id, third.email],
    )
    await db.query('update users set must_change_password = false where email = $1', [third.email])
    const own = await db.query<{ id: string }>(
      `insert into projects (key, name, github_repo, base_branch, claude_signin)
       values ($1, 'Invite project', 'owner/invite', 'main', 'machine') returning id`,
      [ownerKey],
    )
    await addPath(db, own.rows[0]!.id, ownerRepo)
    await db.query(
      `insert into project_members (project_id, user_id, role)
       select $1, id, 'owner' from users where email = $2`,
      [own.rows[0]!.id, owner.email],
    )
    await db.query('update users set must_change_password = false where email = $1', [owner.email])
    const projectIds = new Map<string, string>()
    for (const [name, account] of Object.entries(accounts)) {
      await db.query('update users set must_change_password = false where email = $1', [
        account.email,
      ])
      let projectId = projectIds.get(account.key)
      if (projectId === undefined) {
        const project = await db.query<{ id: string }>(
          `insert into projects (key, name, github_repo, base_branch, claude_signin)
           values ($1, $2, 'owner/runners', 'main', 'machine') returning id`,
          [account.key, `Project ${account.key}`],
        )
        projectId = project.rows[0]!.id
        await addPath(db, projectId, targetRepository(root, `runners-${account.key}`))
        projectIds.set(account.key, projectId)
        await db.query(
          `insert into project_test_commands (project_id, name, command, is_default)
           values ($1, 'tests', 'npm test', true)`,
          [projectId],
        )
      }
      await db.query(
        `insert into project_members (project_id, user_id, role)
         select $1, id, $3 from users where email = $2`,
        [projectId, account.email, name === 'leaver' ? 'member' : 'owner'],
      )
    }
  } finally {
    await db.end()
  }
  const handOver = await runTool(
    'npx',
    ['tsx', 'server/scripts/project-hand-over.ts', first.email, key],
    env,
  )
  if (handOver.status !== 0)
    throw new Error(`project:hand-over failed:\n${handOver.stdout}\n${handOver.stderr}`)
  cleanup.start('hosted', process.execPath, serverArgs, isolated(root, env))
  await waitForHealth(port)
  Object.assign(runnerAccounts, accounts)
  published.hosted = {
    baseURL: `http://127.0.0.1:${port}`,
    key,
    first,
    second,
    third,
    owner: { ...owner, key: ownerKey, name: 'Invite project' },
  }
}

/** A hosted server with an OpenID Connect and a GitHub sign-in, both served by a fake of the journey's own. */
async function startProviderServer(cleanup: Cleanup): Promise<void> {
  const root = cleanup.directory('board-ui-providers-')
  const port = await freePort()
  const databaseUrl = await cleanup.database()
  const home = join(root, 'server-home')
  mkdirSync(home)
  const baseURL = `http://127.0.0.1:${port}`
  const email = 'person@example.com'
  const fake = await fakeProviders(email)
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    MACHINE_ID: UI_MACHINE_ID,
    RUNNER_KEY,
    PORT: String(port),
    LOG_LEVEL: 'warn',
    PR_POLL_MS: '3600000',
    GIT_CLONE_BASE: join(root, 'clones'),
    BOARD_HOME: home,
    AUTH_MODE: 'hosted',
    PUBLIC_URL: baseURL,
    OIDC_ISSUER: fake.url,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET: 'journey-secret',
    GITHUB_OAUTH_CLIENT_ID: GITHUB_CLIENT_ID,
    GITHUB_OAUTH_CLIENT_SECRET: 'journey-secret',
    GITHUB_OAUTH_URL: fake.url,
    ...githubSettings(fake.url),
  }
  await migrate(env)
  const made = await runTool('npx', ['tsx', 'server/scripts/user-add.ts', email], env)
  if (made.status !== 0) throw new Error(`user:add failed:\n${made.stdout}\n${made.stderr}`)
  const key = 'PRVX'
  const db = new pg.Client({ connectionString: databaseUrl })
  await db.connect()
  try {
    const provider = await db.query<{ id: string }>(
      `insert into projects (key, name, github_repo, base_branch, claude_signin)
       values ($1, 'Provider project', 'owner/provider', 'main', 'machine') returning id`,
      [key],
    )
    await addPath(db, provider.rows[0]!.id, targetRepository(root, 'provider'))
  } finally {
    await db.end()
  }
  const handOver = await runTool(
    'npx',
    ['tsx', 'server/scripts/project-hand-over.ts', email, key],
    env,
  )
  if (handOver.status !== 0)
    throw new Error(`project:hand-over failed:\n${handOver.stdout}\n${handOver.stderr}`)
  cleanup.start('providers', process.execPath, serverArgs, isolated(root, env))
  await waitForHealth(port)
  providerPublished.runtime = { baseURL, email, key }
  // The fake ends with the worker's other fakes.
  cleanupFake(cleanup, fake)
}

function cleanupFake(cleanup: Cleanup, fake: { close(): Promise<void> }): void {
  cleanup.adopt(fake)
}

interface WorkerFixtures {
  /** A hosted server whose only way in is a provider; started only in a worker whose test lists it. */
  providerServer: undefined
  /** The worker's own database, server, runner and repositories; started for every worker. */
  stack: undefined
  /** A server in `hosted` mode on a database of its own; started only in a worker whose test lists it. */
  hostedServer: undefined
}

export const test = base.extend<object, WorkerFixtures>({
  stack: [
    async ({}, use) => {
      const cleanup = new Cleanup(adminUrl())
      await started(cleanup, () => startStack(cleanup))
      try {
        await use(undefined)
      } finally {
        published.stack = undefined
        await cleanup.run()
      }
    },
    { scope: 'worker', auto: true, timeout: 240_000 },
  ],
  providerServer: [
    async ({ stack: _stack }, use) => {
      const cleanup = new Cleanup(adminUrl())
      await started(cleanup, () => startProviderServer(cleanup))
      try {
        await use(undefined)
      } finally {
        providerPublished.runtime = undefined
        await cleanup.run()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  hostedServer: [
    async ({ stack: _stack }, use) => {
      const cleanup = new Cleanup(adminUrl())
      await started(cleanup, () => startHosted(cleanup))
      try {
        await use(undefined)
      } finally {
        published.hosted = undefined
        await cleanup.run()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
})
