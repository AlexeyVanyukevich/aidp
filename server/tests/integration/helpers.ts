import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { buildApp, type AppDeps } from '../../src/app.js'
import type { Config } from '../../src/config.js'
import { createDb } from '../../src/db/client.js'
import { createGithubClient, type GithubClientOptions } from '../../src/modules/github/client.js'
import { createGithub, type Github } from '../../src/modules/github/resolver.js'
import type { Gh } from '../../src/modules/runs/pr-poller.js'
import type { Database } from '../../src/db/schema.js'
import type { PathRules } from '../../src/modules/projects/repo-path.js'
import { newToken } from '../../src/shared/tokens.js'
import { hashPassword } from '../../src/shared/password.js'
import type { TaskState } from '../../src/shared/vocabulary.js'
import { fileDatabaseUrl, onFileEnd } from './file-database.js'
import { insertRawProject, seedTask, TEST_MACHINE_ID } from './fixtures.js'

export { TEST_MACHINE_ID }

/**
 * The suites' default path rules: POSIX rules on every OS, every absolute path a folder whose real
 * path is itself, so the repository paths tests register (`/repos/pay`) mean the same on Windows,
 * macOS and Ubuntu. A test about paths injects its own.
 */
export const ANY_FOLDER: PathRules = {
  platform: 'linux',
  realpath: (path) => path,
  stat: (path) => (path.startsWith('/') ? 'directory' : null),
}

let cached: Kysely<Database> | undefined

export function getTestDb(): Kysely<Database> {
  if (cached === undefined) {
    const url = fileDatabaseUrl()
    if (url === undefined) throw new Error('only an integration test file has a database')
    cached = createDb(url)
    onFileEnd(closeTestDb)
  }
  return cached
}

export async function closeTestDb(): Promise<void> {
  await cached?.destroy()
  cached = undefined
}

export async function resetDb(): Promise<void> {
  await sql`truncate table events, phases, artifacts, approval_requests, run_tokens, runs,
    specs, tasks, projects, prices restart identity cascade`.execute(getTestDb())
  // Projects reference accounts, so the cascade above does not reach them.
  await sql`delete from claude_accounts`.execute(getTestDb())
  await sql`delete from sessions`.execute(getTestDb())
  // The built-in user outlives a reset, and so would a runner of theirs.
  await sql`delete from runners`.execute(getTestDb())
  await sql`delete from users where not is_builtin`.execute(getTestDb())
  // No table references it, so the truncate's cascade does not reach it.
  await sql`delete from runner_sightings`.execute(getTestDb())
  // One row that outlives a reset, back to the defaults the migration gives it.
  await sql`update board_settings set resume_at_reset = false, context_ceiling_tokens = 150000,
    board_project_key = 'AIDP', claude_allow_untested = false`.execute(getTestDb())
}

/** A name that never resolves: a test that reaches GitHub injects its own `githubFetch`. */
export const FAKE_GITHUB_URL = 'http://github.invalid'

/** The board's way to GitHub over the test database, with no credential on the machine. */
export function githubOf(gh: Gh | null, fetch?: GithubClientOptions['fetch']): Github {
  return createGithub({
    db: getTestDb(),
    authMode: 'local',
    client: createGithubClient({
      baseUrl: FAKE_GITHUB_URL,
      ...(fetch === undefined ? {} : { fetch }),
    }),
    credential: async () => (fetch === undefined ? null : 'ghp_test_token'),
    gh,
    log: { warn: () => undefined },
  })
}

export const TEST_RUNNER_KEY = 'r'.repeat(40)

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    // A unit file has no database, and a config it builds is never connected to.
    databaseUrl: fileDatabaseUrl() ?? 'postgres://unit.invalid/none',
    port: 0,
    host: '127.0.0.1',
    allowedHosts: ['localhost', '127.0.0.1'],
    runnerKey: TEST_RUNNER_KEY,
    logLevel: 'silent',
    prPollMs: 180_000,
    claimWaitMs: 0,
    sweepMs: 60_000,
    ghBin: 'gh',
    authMode: 'local',
    githubApiUrl: FAKE_GITHUB_URL,
    home: join(process.env.BOARD_HOME!, 'aidp-test-home'),
    machineId: TEST_MACHINE_ID,
    cloneBase: 'https://github.com',
    ...overrides,
  }
}

/**
 * Built and made ready, so the bus is listening before a test waits on it. `extend` adds routes
 * a test needs before the app is sealed. `app.inject` sends `Host: localhost:80`, which the
 * host check allows.
 */
export async function buildTestApp(
  overrides: Partial<Omit<AppDeps, 'config' | 'db'>> & { config?: Partial<Config> } = {},
  extend?: (app: FastifyInstance) => void,
): Promise<FastifyInstance> {
  const { config, ...rest } = overrides
  const app = await buildApp({
    config: testConfig(config),
    db: getTestDb(),
    paths: ANY_FOLDER,
    // Never the machine's own git credential or gh login.
    credential: async () => null,
    gh: null,
    ...rest,
  })
  extend?.(app)
  await app.ready()
  return app
}

/** The built-in user's id: the acting user of every request in `local` mode. */
export async function builtinUserId(): Promise<string> {
  const row = await getTestDb()
    .selectFrom('users')
    .select('id')
    .where('is_builtin', '=', true)
    .executeTakeFirstOrThrow()
  return row.id
}

export const TEST_PASSWORD = 'a long enough password'

/** An account made directly, with a password that already satisfies the length rule. */
export async function createUser(
  email: string,
  options: { password?: string; mustChange?: boolean } = {},
): Promise<{ id: string; email: string; password: string }> {
  const password = options.password ?? TEST_PASSWORD
  const row = await getTestDb()
    .insertInto('users')
    .values({
      email,
      password_hash: await hashPassword(password),
      must_change_password: options.mustChange ?? false,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { id: row.id, email, password }
}

/** A project row with its owner membership, with no repository checks. */
export async function createProject(
  key: string,
  ownerId: string,
  repoPath = `/repos/${key.toLowerCase()}`,
): Promise<string> {
  const id = await insertRawProject(getTestDb(), {
    key,
    githubRepo: `acme/${key.toLowerCase()}`,
    path: repoPath,
    machineId: TEST_MACHINE_ID,
  })
  await getTestDb()
    .insertInto('project_members')
    .values({ project_id: id, user_id: ownerId, role: 'owner' })
    .execute()
  return id
}

export async function addMember(projectId: string, userId: string): Promise<void> {
  await getTestDb()
    .insertInto('project_members')
    .values({ project_id: projectId, user_id: userId, role: 'member' })
    .execute()
}

/** Signs in and returns the `Cookie` header value to send afterwards. */
export async function signIn(
  app: FastifyInstance,
  email: string,
  password = TEST_PASSWORD,
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in',
    payload: { email, password },
  })
  if (response.statusCode !== 200) throw new Error(`sign-in answered ${response.statusCode}`)
  const header = response.headers['set-cookie']
  const line = Array.isArray(header) ? header[0] : header
  const pair = line?.split(';')[0]
  if (pair === undefined) throw new Error('sign-in set no cookie')
  return pair
}

/**
 * A registered runner of a user, inserted directly: its id, and the key a request sends. It serves
 * every project unless `projects` names some.
 */
export async function createRunner(
  ownerId: string,
  options: { name?: string; projects?: string[]; removed?: boolean } = {},
): Promise<{ id: string; key: string; auth: { authorization: string } }> {
  const { token, hash } = newToken()
  const row = await getTestDb()
    .insertInto('runners')
    .values({
      owner_id: ownerId,
      name: options.name ?? `runner-${hash.slice(0, 8)}`,
      key_hash: hash,
      all_projects: options.projects === undefined,
      last_seen_at: null,
      removed_at: options.removed === true ? new Date() : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  for (const projectId of options.projects ?? [])
    await getTestDb()
      .insertInto('runner_projects')
      .values({ runner_id: row.id, project_id: projectId })
      .execute()
  return { id: row.id, key: token, auth: { authorization: `Bearer ${token}` } }
}

let seededTasks = 0

/**
 * A run of a new task, or of `taskId`, inserted as it would stand mid-flight. A delivery run gets
 * an approved spec, which the database requires of it.
 */
export async function seedRun(
  projectId: string,
  values: {
    kind: 'spec' | 'delivery' | 'title' | 'help' | 'ideas'
    started_by: string
    status: 'queued' | 'running' | 'paused' | 'blocked' | 'succeeded' | 'cancelled' | 'failed'
    state?: TaskState
    taskId?: string
    number?: number
    runner_id?: string
    pending?: 'resume' | 'cleanup'
    continues_run?: number
    cancel_requested?: boolean
  },
): Promise<{ runId: string; taskId: string | null }> {
  const { state = 'ready', taskId: known, number = 1, ...run } = values
  const db = getTestDb()
  let taskId = known ?? null
  if (taskId === null && run.kind !== 'ideas') {
    taskId = (await seedTask(db, projectId, { state, number: ++seededTasks })).id
    if (run.kind === 'delivery')
      await db
        .insertInto('specs')
        .values({ task_id: taskId, version: 1, body_md: 'b', status: 'approved', criteria: null })
        .execute()
  }
  const row = await db
    .insertInto('runs')
    .values({
      ...run,
      task_id: taskId,
      ...(run.kind === 'ideas' ? { project_id: projectId } : {}),
      ...(run.kind === 'delivery' ? { spec_version: 1 } : {}),
      number,
      queued_at: run.status === 'queued' || run.pending !== undefined ? new Date() : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { runId: row.id, taskId }
}

/** A help on a run: a question's when it has an approval, else one of the card's decisions. */
export async function seedHelp(
  runId: string,
  values: {
    status: 'queued' | 'running'
    runner_id?: string
    approvalId?: string
    subject?: object
  },
): Promise<string> {
  const question = values.approvalId !== undefined
  const row = await getTestDb()
    .insertInto('helps')
    .values({
      run_id: runId,
      approval_id: values.approvalId ?? null,
      decision: question ? 'question' : 'stopped_run',
      subject: values.subject === undefined ? null : JSON.stringify(values.subject),
      question_index: null,
      mode: question ? 'suggest' : 'recommend',
      status: values.status,
      result: null,
      reason: null,
      phase_id: null,
      runner_id: values.runner_id ?? null,
      started_at: null,
      ended_at: null,
      last_heartbeat_at: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

export async function seedApproval(runId: string): Promise<string> {
  const row = await getTestDb()
    .insertInto('approval_requests')
    .values({
      run_id: runId,
      phase_id: null,
      kind: 'question',
      question: 'q',
      options: '[]',
      recommendation: null,
      context_md: null,
      status: 'open',
      answer: null,
      checkpoint: null,
      answered_at: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}
