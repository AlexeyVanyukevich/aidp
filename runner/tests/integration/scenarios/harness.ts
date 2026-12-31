import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, inject, it } from 'vitest'
import { type FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { buildApp } from '../../../../server/src/app.js'
import { createDb } from '../../../../server/src/db/client.js'
import { type Database } from '../../../../server/src/db/schema.js'
import { Daemon } from '../../../src/daemon.js'
import { type KeepAwake } from '../../../src/keep-awake.js'
import { loadRunnerConfig } from '../../../src/config.js'
import { pushToMain, targetRepository, useTestGitIdentity } from '../target-repo.js'
import { endTree, nodeHost, STOP_REQUEST } from '@board/platform'
import { fakeClaude, fakeGh } from '../../fake/programs.js'
import { fakeGithub, type FakeGithub } from '../../fake/fake-github.js'
import { TEST_MACHINE_ID } from '../../../../server/tests/integration/fixtures.js'

/** The machine the scenario server answers for, unless a file sets its own. */
export let machineId = TEST_MACHINE_ID

/** The server's clock runs ahead of real time by this much; a test moves it, then resets it. */
export const clock = { offsetMs: 0 }

export let db: Kysely<Database>
export let app: FastifyInstance
export let base: string
export let target: { remote: string; repo: string }
/** Every daemon's GitHub; only one with a token reaches it. */
export let github: FakeGithub

/** The project the board treats as its own, as the board's Settings page sets it. */
export const setBoardProject = (key: string | null) =>
  db.updateTable('board_settings').set({ board_project_key: key }).execute()

/** The tables a scenario fills, emptied before each one. */
const TABLES =
  'events, phases, artifacts, approval_requests, run_tokens, runs, specs, tasks, projects, claude_accounts, prices'

/**
 * Registers the hooks every scenario file needs: its own database, copied from the migrated
 * template the global setup made, and its own board server on that database.
 */
export function useScenarioBoard(
  file: string,
  options: {
    authMode?: 'local' | 'hosted'
    machineId?: string
    /** Captures the server's log at debug level, for a scenario that greps it. */
    captureServerLog?: boolean
  } = {},
): void {
  machineId = options.machineId ?? TEST_MACHINE_ID
  let maintenance: Kysely<Database> | undefined
  let name = ''
  let databaseUrl = ''

  beforeAll(async () => {
    if (options.captureServerLog === true) captureStdout()
    useTestGitIdentity()
    github = await fakeGithub()
    const maintenanceUrl = inject('scenarioMaintenanceUrl')
    const template = inject('scenarioTemplate')
    // Unique within the run, and on a shared server: the template's name, cut to keep within
    // PostgreSQL's 63 bytes, and the file's base name, as a SQL identifier.
    name = `${template.slice(0, 26)}_${basename(file, '.test.ts').replaceAll('-', '_')}`
    maintenance = createDb(maintenanceUrl)
    await sql.raw(`drop database if exists ${name} with (force)`).execute(maintenance)
    await copyTemplate(maintenance, name, template)
    const url = new URL(maintenanceUrl)
    url.pathname = `/${name}`
    databaseUrl = url.toString()
    db = createDb(databaseUrl)
    app = await buildApp({
      db,
      clock: () => new Date(Date.now() + clock.offsetMs),
      config: {
        databaseUrl,
        port: 0,
        host: '127.0.0.1',
        allowedHosts: ['127.0.0.1', 'localhost'],
        authMode: options.authMode ?? 'local',
        machineId,
        runnerKey: RUNNER_KEY,
        logLevel: options.captureServerLog === true ? 'debug' : 'silent',
        prPollMs: 180_000,
        claimWaitMs: 0,
        sweepMs: 60_000,
        ghBin: 'gh',
        home: join(tmpdir(), 'scenario-board-home'),
        cloneBase: 'https://github.com',
        githubApiUrl: github.url,
        secretsKey: Buffer.alloc(32, 7),
      },
      // Never the machine's own git credential.
      credential: async () => null,
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    base = `http://127.0.0.1:${address.port}`
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    restoreStdout()
    await github?.close()
    await db?.destroy()
    if (maintenance !== undefined) {
      await sql.raw(`drop database if exists ${name} with (force)`).execute(maintenance)
      await maintenance.destroy()
    }
  })

  beforeEach(async () => {
    await sql`truncate table ${sql.raw(TABLES)} restart identity cascade`.execute(db)
    github.reset()
    // The board's own project is AIDP unless a scenario file says otherwise.
    await setBoardProject('AIDP')
    target = targetRepository()
    // The setup scenarios write a marker the fake builder's `git add -A` would otherwise commit.
    pushToMain(target.repo, { '.gitignore': 'setup.marker\n' }, 'ignore the setup marker')
    const pay = await db
      .insertInto('projects')
      .values({
        key: 'PAY',
        name: 'Payments',
        github_repo: 'owner/pay',
        base_branch: 'main',
        // What the scenarios' commands are given, in place of the old environment variable.
        test_timeout_seconds: 60,
        // A new project chooses nothing and its runs block: the scenarios run on the machine's login.
        claude_signin: 'machine',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('project_paths')
      .values({ project_id: pay.id, machine_id: machineId, repo_path: target.repo })
      .execute()
    await db
      .insertInto('project_test_commands')
      .values({
        project_id: pay.id,
        name: 'tests',
        command: 'test -f src/retry.ts',
        is_default: true,
      })
      .execute()
  })
}

/** What the server wrote to its log while a scenario file captured it. */
export const serverLog: string[] = []
let realWrite: typeof process.stdout.write | undefined

function captureStdout(): void {
  if (realWrite !== undefined) return
  realWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    serverLog.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    // Swallowed: a scenario that asks for the log reads it from `serverLog`, not the test output.
    const done = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined
    done?.()
    return true
  }) as typeof process.stdout.write
}

function restoreStdout(): void {
  if (realWrite !== undefined) process.stdout.write = realWrite
  realWrite = undefined
}

/** Copies the template; it fails while another connection to the template is still closing. */
async function copyTemplate(
  maintenance: Kysely<Database>,
  name: string,
  template: string,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql.raw(`create database ${name} template ${template}`).execute(maintenance)
      return
    } catch (error) {
      if (attempt >= 20) throw error
      await new Promise((done) => setTimeout(done, 250))
    }
  }
}

export const WINDOWS = process.platform === 'win32'

export const RUNNER_KEY = 'r'.repeat(40)

export const FAKE_CLAUDE = fakeClaude()

export const FAKE_GH = fakeGh()

/**
 * A copy of this process's environment that reaches no real GitHub credential: no
 * `BOARD_GITHUB_TOKEN`, and a git with no system or user configuration to name a helper.
 */
export function isolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env))
    if (name.toUpperCase() === 'BOARD_GITHUB_TOKEN') delete env[name]
  const home = mkdtempSync(join(tmpdir(), 'scenario-git-home-'))
  const gitconfig = join(home, 'gitconfig')
  writeFileSync(gitconfig, '')
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitconfig,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
  }
}

/** What an in-process daemon is given in place of this machine's environment and git credential. */
const noCredential = () => ({
  env: isolatedEnv(),
  credential: async () => null,
  account: async () => null,
})

export const SPEC = `## Requirements
1. R1 – Retries back off
## Acceptance criteria
- AC1 (R1): Given a failure Then it retries after 1, 2 and 4 seconds
## Open questions
`

export const PLAN = {
  summary: 'One step',
  confidence: 'high',
  steps: [{ title: 'Delays', requirements: ['R1'], files: ['src/retry.ts'] }],
  checks: [{ criterion: 'AC1', how: 'read the delays' }],
}

export const report = (status: 'pass' | 'fail') => ({
  tool: 'save_report',
  args: {
    summary: status,
    criteria: [{ id: 'AC1', status, evidence: 'src/retry.ts' }],
    proofs: [],
  },
})

/** The few response fields these scenarios read. */
export interface RunJson {
  id: string
  status: string
  pr_number: number | null
  branch: string | null
  failure_reason: string | null
  fix_loops: number
  current_phase: string | null
  phases: { name: string; status: string; interrupted: boolean }[]
}

/** The signed-in user a hosted board's `api` calls act as; a local board needs none. */
export const session = { cookie: '' }

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(session.cookie === '' ? {} : { cookie: session.cookie }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return (response.status === 204 ? undefined : await response.json()) as T
}

export const runs = (taskId: string) => api<RunJson[]>('GET', `/api/tasks/${taskId}/runs`)

/** A task with an approved spec and a queued run, as the owner leaves it. */
export async function approvedTask(title = 'Back off retries'): Promise<string> {
  const task = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title })
  const spec = await api<{ id: string }>('POST', `/api/tasks/${task.id}/specs`, { body_md: SPEC })
  await api('POST', `/api/specs/${spec.id}/approve`)
  return task.id
}

/** No scenario daemon starts a real caffeinate: only the keep-awake test does. */
export const NO_HOLD: KeepAwake = { take: () => () => {} }

export function daemon(
  script: object,
  overrides: ConstructorParameters<typeof Daemon>[1] = {},
  /** False for a runner without the GitHub CLI: no GH_BIN, so its config holds none (AIDP-298). */
  withGh = true,
): Daemon {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-'))
  const scriptPath = join(dir, 'script.json')
  writeFileSync(scriptPath, JSON.stringify(script))
  process.env.FAKE_CLAUDE_SCRIPT = scriptPath
  return new Daemon(
    loadRunnerConfig({
      RUNNER_KEY,
      BOARD_URL: base,
      RUNNER_ID: 'test-runner',
      CLAUDE_BIN: FAKE_CLAUDE,
      ...(withGh ? { GH_BIN: FAKE_GH } : {}),
      BOARD_HOME: join(dir, 'home'),
      CLAIM_WAIT_MS: '1',
      HEARTBEAT_MS: '200',
      RETRY_WAITS_MS: '200,200,200',
      GITHUB_API_URL: github.url,
    }),
    { keepAwake: NO_HOLD, ...noCredential(), ...overrides },
  )
}

export const state = async (taskId: string) =>
  (await api<{ state: string }>('GET', `/api/tasks/${taskId}`)).state

// ── Slice 2: pauses, blocks and resumes ─────────────────────────────────────────────────────

export const BOARD_CLI = join(import.meta.dirname, '../../../bin/board-cli.mjs')

export const builds = (content: string, message = 'back off') => [
  { edit: 'src/retry.ts', content },
  { commit: message },
]

export const ASK = {
  tool: 'request_approval',
  args: {
    question: 'How many retries?',
    options: [
      { id: 'a', label: 'Three' },
      { id: 'b', label: 'Four', impact: 'Matches the email worker' },
    ],
    recommendation: 'b',
  },
}

/**
 * Daemons that share one home and one script, so a later one resumes what an earlier one left.
 * `child()` runs one as its own process, which a test can kill or stop.
 */
export function fleet(script: object, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-'))
  const scriptPath = join(dir, 'script.json')
  const log = join(dir, 'claude.log')
  writeFileSync(scriptPath, JSON.stringify(script))
  writeFileSync(log, '')
  const vars: Record<string, string> = {
    RUNNER_KEY,
    BOARD_URL: base,
    RUNNER_ID: 'test-runner',
    CLAUDE_BIN: FAKE_CLAUDE,
    GH_BIN: FAKE_GH,
    BOARD_HOME: join(dir, 'home'),
    CLAIM_WAIT_MS: '1',
    HEARTBEAT_MS: '200',
    PAUSE_GRACE_MS: '400',
    STOP_GRACE_MS: '400',
    MARKER_POLL_MS: '50',
    RETRY_WAITS_MS: '200,200,200',
    GITHUB_API_URL: github.url,
    ...env,
  }
  process.env.FAKE_CLAUDE_SCRIPT = scriptPath
  process.env.FAKE_CLAUDE_LOG = log
  const children: ChildProcess[] = []
  return {
    home: join(dir, 'home'),
    daemon: () => new Daemon(loadRunnerConfig(vars), { keepAwake: NO_HOLD, ...noCredential() }),
    daemonWith: (env: Record<string, string>, overrides: ConstructorParameters<typeof Daemon>[1]) =>
      new Daemon(loadRunnerConfig({ ...vars, ...env }), {
        keepAwake: NO_HOLD,
        ...noCredential(),
        ...overrides,
      }),
    child: () => {
      // Its own process group off Windows: board-cli runs the daemon under tsx, as a child
      // process, and a runner dies only when the whole group does. Windows has no groups, and a
      // detached child there gets a console of its own.
      const child = spawn(process.execPath, [BOARD_CLI, 'daemon'], {
        env: { ...isolatedEnv(), ...vars, CLAIM_WAIT_MS: '200' },
        stdio: process.env.SCENARIO_DEBUG ? 'inherit' : 'ignore',
        detached: !WINDOWS,
        windowsHide: true,
      })
      children.push(child)
      return {
        // A stop goes to the wrapper alone, as `./run stop` sends it, and the daemon stops its own
        // children. The same signal to the whole group also kills the fake agent under the daemon,
        // and a loaded machine shows the daemon seeing that death before the stop.
        /** Asks the runner to stop as an owner does: SIGTERM to the wrapper, or its stop file on Windows. */
        stop: () =>
          WINDOWS
            ? writeFileSync(join(vars.BOARD_HOME!, STOP_REQUEST), '')
            : process.kill(child.pid!, 'SIGTERM'),
        /** Ends the runner at once, as a crash does. */
        crash: () => killDaemon(child),
        // Off Windows the whole group, not its first process: the wrapper can exit on SIGTERM
        // before the daemon under it has blocked or failed its run, which a loaded machine shows.
        // On Windows the wrapper waits for its daemon, so its own exit is the end.
        exited: async () => {
          if (WINDOWS) {
            if (child.exitCode !== null || child.signalCode !== null) return
            await new Promise((done) => child.once('exit', done))
            return
          }
          for (;;) {
            try {
              process.kill(-child.pid!, 0)
            } catch {
              return
            }
            await new Promise((done) => setTimeout(done, 50))
          }
        },
      }
    },
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map(
          (l) =>
            JSON.parse(l) as { agent: string; resumed?: boolean; prompt?: string; denied?: string },
        )
        // An interrupt line is logged as `{ interrupted }`, with no `agent`: it is no call.
        .filter((c) => 'agent' in c),
    stopAll: () => Promise.all(children.map(killDaemon)),
  }
}

/**
 * Ends a daemon's process and all it started, with no grace: SIGKILL to its group off Windows,
 * its tree on Windows. One already gone is left alone.
 */
async function killDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (WINDOWS) {
    await endTree(child.pid!, { platform: process.platform, host: nodeHost, graceMs: 0 })
    return
  }
  try {
    process.kill(-child.pid!, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

export const task = (taskId: string) =>
  api<{
    state: string
    approval: { id: string; kind: string } | null
    block: { cause: string; stage: string; command?: string } | null
  }>('GET', `/api/tasks/${taskId}`)

export const answer = (approvalId: string, body: object) =>
  api('POST', `/api/approvals/${approvalId}/answer`, body)

export { DAEMON_WAIT_MS, until } from './wait.js'

// Slice 3: a spec run, from Draft spec to Spec review (spec §5), on the spec-writer's recordings.
export const DESCRIPTION = 'Retry failed webhooks, backing off between tries.'

export const QUESTIONS = {
  tool: 'request_approval',
  args: {
    kind: 'questions',
    questions: [
      {
        question: 'How many retries?',
        options: [{ id: 'three', label: 'Three' }],
        recommendation: 'three',
      },
      { question: 'Which errors?' },
    ],
  },
}

export const SAVE = { tool: 'save_spec', args: { body_md: SPEC } }

/** A Backlog task with a description, its Draft spec pressed. */
export async function draftingTask(title = 'Back off retries'): Promise<string> {
  const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
    title,
    description_md: DESCRIPTION,
  })
  await api('POST', `/api/tasks/${created.id}/actions/draft-spec`)
  return created.id
}

// ── The project's setup command ─────────────────────────────────────────────────────────────

export const setSetup = (command: string | null) =>
  db.updateTable('projects').set({ setup_command: command }).execute()

/** What the run sent as events of one kind. */
export const eventsOf = async (type: string) =>
  db
    .selectFrom('events')
    .select(['tool', 'status', 'payload'])
    .where('type', '=', type as 'error')
    .orderBy('ts')
    .execute()

/** Writes a marker, and notes in the claude log that it was there: whatever claude logs after. */
export const WRITES_MARKER =
  'touch setup.marker && echo "setup $(ls setup.marker)" >> "$FAKE_CLAUDE_LOG"'

export const rawLog = (f: { home: string }) =>
  readFileSync(join(f.home, '..', 'claude.log'), 'utf8')

/** A task whose builder asked and is paused, with its worktree on disk. */
export async function pausedOnQuestion(f: ReturnType<typeof fleet>, title = 'Back off retries') {
  const taskId = await approvedTask(title)
  expect(await f.daemon().runOnce()).toBe('released')
  const waiting = await task(taskId)
  return { taskId, approvalId: waiting.approval!.id }
}

export interface HelpJson {
  id: string
  mode: string
  status: string
  reason: string | null
  result: Record<string, unknown> | null
}

export const helpsOf = (taskId: string) => api<HelpJson[]>('GET', `/api/tasks/${taskId}/helps`)

export const askHelp = (approvalId: string, body: object) =>
  api<HelpJson>('POST', `/api/approvals/${approvalId}/helps`, body)

/** Sets every project to suggest a batch one question at a time, as these scenarios expect. */
export async function suggestOneAtATime(): Promise<void> {
  for (const project of await api<{ key: string }[]>('GET', '/api/projects'))
    await api('PATCH', `/api/projects/${project.key}`, { batch_suggest: 'one' })
}

export const SUGGESTION = {
  tool: 'save_help_result',
  args: { option_id: 'b', reasoning: 'It matches the email worker.', unsure: 'The load.' },
}

// ── Decision helps on the help lane ─────────────────────────────────────────────────────────

/** A Backlog task, where Mark done is offered and so is its check. */
export async function backlogTask(title: string, budget_usd?: number): Promise<string> {
  const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
    title,
    ...(budget_usd === undefined ? {} : { budget_usd }),
  })
  return created.id
}

export async function askCheck(taskId: string): Promise<void> {
  const help = await api<HelpJson>('POST', `/api/tasks/${taskId}/helps`, {
    decision: 'mark_done',
    mode: 'check',
  })
  expect(help.status).toBe('queued')
}

export const NOT_SAVED_REASON = 'the helper ended without saving a result, even when asked to save'

/** The Claude account a scenario's project signs in with, made through the API. */
export async function useAccount(
  name = 'Work',
  token = 'account-token-work',
  project = 'PAY',
): Promise<string> {
  const account = await api<{ id: string }>('POST', '/api/claude-accounts', { name, token })
  await api('PATCH', `/api/projects/${project}`, {
    claude_signin: 'account',
    claude_account_id: account.id,
  })
  return account.id
}
