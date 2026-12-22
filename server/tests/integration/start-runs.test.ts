import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ProjectCommands } from '../../src/db/schema.js'
import { PrPoller, type Gh } from '../../src/modules/runs/pr-poller.js'
import { GOOD_SPEC, seedQueuedRun } from './fixtures.js'
import {
  buildTestApp,
  closeTestDb,
  getTestDb,
  githubOf,
  createUser,
  signIn,
  resetDb,
  TEST_RUNNER_KEY,
} from './helpers.js'

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const answering = (state: string) => async () => ok(JSON.stringify({ state }))

const ghCalls: string[][] = []
let ghImpl: Gh = answering('MERGED')
const gh: Gh = async (args) => {
  ghCalls.push(args)
  return ghImpl(args)
}

let app: FastifyInstance
beforeAll(async () => {
  app = await buildTestApp({ gh })
})
beforeEach(async () => {
  ghCalls.length = 0
  ghImpl = answering('MERGED')
  await resetDb()
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})
const db = () => getTestDb()

const commandsSection = (setup: string) =>
  `## Project commands\n- Setup: ${setup}\n- Test unit (default): \`pnpm test\`\n- Test e2e: \`pnpm e2e\`\n`

/**
 * A Start task in Ready with its queued delivery run, on a project whose own setup command and
 * whose task's chosen test command differ from the approved spec's.
 */
async function startRun(setup = '`pnpm i`') {
  const seeded = await seedQueuedRun(db())
  await db()
    .updateTable('specs')
    .set({ body_md: `${GOOD_SPEC}${commandsSection(setup)}` })
    .where('task_id', '=', seeded.taskId)
    .execute()
  await db()
    .updateTable('projects')
    .set({ setup_command: 'npm ci' })
    .where('id', '=', seeded.projectId)
    .execute()
  const other = await db()
    .insertInto('project_test_commands')
    .values({ project_id: seeded.projectId, name: 'other', command: 'make check' })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db()
    .updateTable('tasks')
    .set({ start: true, test_command_id: other.id })
    .where('id', '=', seeded.taskId)
    .execute()
  return { ...seeded, other: other.id }
}

async function claimRun() {
  const response = await app.inject({
    method: 'POST',
    url: '/api/runner/claim',
    headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
    payload: { runner_id: 'r1' },
  })
  return response.json().work as {
    kind: 'start' | 'resume'
    run: {
      id: string
      start?: boolean
      continues: unknown
      project: { test_command: string; setup_command: string | null }
    }
  }
}

const act = async (taskId: string, action: string, payload?: Record<string, unknown>) => {
  const response = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/actions/${action}`,
    ...(payload === undefined ? {} : { payload }),
  })
  expect(response.statusCode, response.body).toBe(200)
}

const setRun = (id: string, fields: Record<string, unknown>) =>
  db().updateTable('runs').set(fields).where('id', '=', id).execute()
const setState = (id: string, state: 'blocked' | 'failed' | 'review') =>
  db().updateTable('tasks').set({ state }).where('id', '=', id).execute()

const SPEC_COMMANDS = { test_command: 'pnpm test', setup_command: 'pnpm i' }

describe('the claim of a Start task’s delivery run (AC14)', () => {
  it('carries start and the spec’s commands when first, resumed, re-run and continuing', async () => {
    const { taskId } = await startRun()

    const first = await claimRun()
    expect(first.run.start).toBe(true)
    expect(first.run.project).toMatchObject(SPEC_COMMANDS)

    // The one block a run's fixed command is chosen again after.
    await setRun(first.run.id, {
      status: 'blocked',
      block: JSON.stringify({ cause: 'cannot_run', missing: 'command', resumes_at: null }),
      checkpoint: JSON.stringify({ phase: 'plan' }),
    })
    await setState(taskId, 'blocked')
    await act(taskId, 'resume')
    const resumed = await claimRun()
    expect(resumed.kind).toBe('resume')
    expect(resumed.run.start).toBe(true)
    expect(resumed.run.project).toMatchObject(SPEC_COMMANDS)

    await setRun(resumed.run.id, { status: 'failed' })
    await setState(taskId, 'failed')
    await act(taskId, 'rerun')
    const again = await claimRun()
    expect(again.run.id).not.toBe(first.run.id)
    expect(again.run.start).toBe(true)
    expect(again.run.project).toMatchObject(SPEC_COMMANDS)

    await setRun(again.run.id, {
      status: 'succeeded',
      branch: 'board/PAY-1-r2',
      pr_number: 7,
      pr_url: 'https://github.com/owner/pay/pull/7',
    })
    await setState(taskId, 'review')
    // A send-back keeps the run's plan.
    await db()
      .insertInto('artifacts')
      .values({ run_id: again.run.id, phase_id: null, kind: 'plan', body_md: 'p', data: '{}' })
      .execute()
    await act(taskId, 'send-back', { note: 'fix it' })
    const continuing = await claimRun()
    expect(continuing.run.continues).not.toBeNull()
    expect(continuing.run.start).toBe(true)
    expect(continuing.run.project).toMatchObject(SPEC_COMMANDS)
  })

  it('carries no setup command when the spec says none', async () => {
    await startRun('none')
    const first = await claimRun()
    expect(first.run.project).toMatchObject({ test_command: 'pnpm test', setup_command: null })
  })
})

describe('PATCH test_command_id on a Start task (AC14)', () => {
  it('is 409', async () => {
    const { taskId, other } = await startRun()
    for (const test_command_id of [other, null]) {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${taskId}`,
        payload: { test_command_id },
      })
      expect(response.statusCode).toBe(409)
      expect(response.json().error).toBe('conflict')
    }
  })
})

type Command = ProjectCommands['tests'][number]
const test_ = (name: string, command: string, isDefault = false): Command => ({
  name,
  command,
  default: isDefault,
})

const section = ({ setup, tests }: ProjectCommands) =>
  [
    '## Project commands',
    `- Setup: ${setup === null ? 'none' : `\`${setup}\``}`,
    ...tests.map((t) => `- Test ${t.name}${t.default ? ' (default)' : ''}: \`${t.command}\``),
  ].join('\n') + '\n'

/**
 * A Start task in Review whose run opened pull request 7 (or none), with the project's commands
 * as `settings` both now and when the task was started.
 */
async function inReview(
  settings: ProjectCommands,
  spec: ProjectCommands,
  { pr = true }: { pr?: boolean } = {},
) {
  const seeded = await seedQueuedRun(db(), { state: 'review' })
  await db()
    .updateTable('specs')
    .set({ body_md: `${GOOD_SPEC}${section(spec)}` })
    .where('task_id', '=', seeded.taskId)
    .execute()
  await db()
    .updateTable('runs')
    .set({
      status: 'succeeded',
      queued_at: null,
      ...(pr ? { pr_number: 7, pr_url: 'https://github.com/owner/pay/pull/7' } : {}),
    })
    .where('id', '=', seeded.runId)
    .execute()
  await db()
    .updateTable('projects')
    .set({ setup_command: settings.setup })
    .where('id', '=', seeded.projectId)
    .execute()
  await db()
    .deleteFrom('project_test_commands')
    .where('project_id', '=', seeded.projectId)
    .execute()
  for (const t of settings.tests)
    await db()
      .insertInto('project_test_commands')
      .values({
        project_id: seeded.projectId,
        name: t.name,
        command: t.command,
        is_default: t.default,
      })
      .execute()
  await db()
    .updateTable('tasks')
    .set({ start: true, start_settings: JSON.stringify(settings) })
    .where('id', '=', seeded.taskId)
    .execute()
  return seeded
}

const commandRows = (projectId: string) =>
  db()
    .selectFrom('project_test_commands')
    .select(['id', 'name', 'command', 'is_default'])
    .where('project_id', '=', projectId)
    .orderBy('name')
    .execute()

async function settingsNow(projectId: string): Promise<ProjectCommands> {
  const { setup_command } = await db()
    .selectFrom('projects')
    .select('setup_command')
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow()
  const rows = await commandRows(projectId)
  return { setup: setup_command, tests: rows.map((r) => test_(r.name, r.command, r.is_default)) }
}

const taskRow = (id: string) =>
  db()
    .selectFrom('tasks')
    .select(['state', 'start_result'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow()

const poll = () => new PrPoller(db(), githubOf(gh), { warn: () => undefined }).tick()

const BEFORE: ProjectCommands = { setup: 'npm ci', tests: [test_('tests', 'npm test', true)] }
const SPEC: ProjectCommands = { setup: 'pnpm i', tests: [test_('unit', 'pnpm test', true)] }

const WRITES: {
  name: string
  before: ProjectCommands
  spec: ProjectCommands
  after: ProjectCommands
  /** The entry that was the default keeps its id under this name. */
  keeps: [string, string]
}[] = [
  {
    name: 'a new default name',
    before: BEFORE,
    spec: SPEC,
    after: SPEC,
    keeps: ['tests', 'unit'],
  },
  {
    name: 'no setup',
    before: BEFORE,
    spec: { setup: null, tests: SPEC.tests },
    after: { setup: null, tests: SPEC.tests },
    keeps: ['tests', 'unit'],
  },
  {
    name: 'a name another entry holds',
    before: { setup: null, tests: [test_('tests', 'npm test', true), test_('Unit', 'old')] },
    spec: SPEC,
    after: {
      setup: 'pnpm i',
      tests: [test_('tests', 'npm test'), test_('Unit', 'pnpm test', true)],
    },
    keeps: ['tests', 'tests'],
  },
  {
    name: 'extra commands, one already named, none removed',
    before: {
      setup: null,
      tests: [test_('tests', 'npm test', true), test_('E2E', 'old'), test_('lint', 'eslint')],
    },
    spec: {
      setup: 'pnpm i',
      tests: [test_('unit', './not-in-any-clone', true), test_('e2e', 'e'), test_('types', 'tsc')],
    },
    after: {
      setup: 'pnpm i',
      tests: [
        test_('E2E', 'e'),
        test_('lint', 'eslint'),
        test_('types', 'tsc'),
        test_('unit', './not-in-any-clone', true),
      ],
    },
    keeps: ['tests', 'unit'],
  },
]

const byName = (commands: ProjectCommands) => ({
  ...commands,
  tests: [...commands.tests].sort((a, b) => a.name.localeCompare(b.name)),
})

/** A review help of the pull request that offers a merge. */
async function mergeHelp(taskId: string, prRunId: string): Promise<string> {
  const run = await db()
    .insertInto('runs')
    .values({ task_id: taskId, kind: 'help', number: 1, status: 'succeeded' })
    .returning('id')
    .executeTakeFirstOrThrow()
  const help = await db()
    .insertInto('helps')
    .values({
      run_id: run.id,
      decision: 'pull_request',
      mode: 'code_review',
      status: 'succeeded',
      subject: JSON.stringify({ pr_run_id: prRunId }),
      result: JSON.stringify({
        mode: 'code_review',
        verdict: 'ready',
        blockers: 0,
        findings: [],
        next_step: 'merge',
        reasoning: 'r',
        unsure: 'u',
        commit: 'a'.repeat(40),
        skipped: [],
      }),
      created_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return help.id
}

/** Projects published as updated while `act` runs. */
async function published(act: () => Promise<unknown>): Promise<string[]> {
  const keys: string[] = []
  const stop = app.bus.subscribe((message) => {
    if (message.topic === 'project.updated') keys.push(message.key)
  })
  await act()
  await new Promise((resolve) => setTimeout(resolve, 200))
  stop()
  return keys
}

describe('a merged Start task writes its commands (AC18)', () => {
  it.each(WRITES)('from the poller: $name', async (row) => {
    const { taskId, projectId } = await inReview(row.before, row.spec)
    const [was] = (await commandRows(projectId)).filter((r) => r.name === row.keeps[0])

    expect(await published(poll)).toEqual(['PAY'])

    expect(byName(await settingsNow(projectId))).toEqual(byName(row.after))
    const kept = (await commandRows(projectId)).find((r) => r.name === row.keeps[1])
    expect(kept!.id).toBe(was!.id)
    expect(await taskRow(taskId)).toEqual({
      state: 'done',
      start_result: { outcome: 'written', ...row.spec },
    })
  })

  it('from the merge action', async () => {
    const { taskId, projectId, runId } = await inReview(BEFORE, SPEC)
    const helpId = await mergeHelp(taskId, runId)
    ghImpl = async () => ok()
    const response = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/helps/${helpId}/merge`,
      payload: {},
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(await settingsNow(projectId)).toEqual(SPEC)
    expect((await taskRow(taskId)).start_result).toEqual({ outcome: 'written', ...SPEC })
  })

  it.each([
    { name: 'another setup command', change: { setup_command: 'make' } },
    { name: 'another test command', change: { command: 'make check' } },
  ])('writes nothing after $name', async ({ change }) => {
    const { taskId, projectId } = await inReview(BEFORE, SPEC)
    if ('command' in change)
      await db()
        .updateTable('project_test_commands')
        .set(change)
        .where('project_id', '=', projectId)
        .execute()
    else await db().updateTable('projects').set(change).where('id', '=', projectId).execute()
    const changed = await settingsNow(projectId)

    await poll()

    expect(await settingsNow(projectId)).toEqual(changed)
    expect(await taskRow(taskId)).toEqual({
      state: 'done',
      start_result: { outcome: 'settings_changed', ...SPEC },
    })
  })

  it('writes nothing again on a later move', async () => {
    const { taskId, projectId } = await inReview(BEFORE, SPEC)
    await poll()
    // Every setting is put back as the task started from, so only the recorded result stops a write.
    await db()
      .updateTable('projects')
      .set({ setup_command: BEFORE.setup })
      .where('id', '=', projectId)
      .execute()
    const [started] = BEFORE.tests
    await db()
      .updateTable('project_test_commands')
      .set({ name: started!.name, command: started!.command })
      .where('project_id', '=', projectId)
      .execute()
    await db().updateTable('tasks').set({ state: 'review' }).where('id', '=', taskId).execute()

    expect(await published(poll)).toEqual([])

    expect(await settingsNow(projectId)).toEqual(BEFORE)
    expect(await taskRow(taskId)).toEqual({
      state: 'done',
      start_result: { outcome: 'written', ...SPEC },
    })
  })
})

async function addOwnerOf(projectId: string): Promise<void> {
  const user = await createUser('owner@example.com')
  await db()
    .insertInto('project_members')
    .values({ project_id: projectId, user_id: user.id, role: 'owner' })
    .execute()
}

const markDone = (taskId: string) =>
  app.inject({ method: 'PATCH', url: `/api/tasks/${taskId}`, payload: { state: 'done' } })

const BY_HAND: { name: string; gh: Gh; pr?: boolean; outcome: string; asked: number }[] = [
  { name: 'merged', gh: answering('MERGED'), outcome: 'written', asked: 1 },
  { name: 'open', gh: answering('OPEN'), outcome: 'not_merged', asked: 1 },
  { name: 'closed', gh: answering('CLOSED'), outcome: 'not_merged', asked: 1 },
  {
    name: 'an error',
    gh: async () => ({ code: 1, stdout: '', stderr: 'HTTP 502' }),
    outcome: 'unreadable',
    asked: 1,
  },
  {
    name: 'no gh',
    gh: () => Promise.reject(new Error('spawn gh ENOENT')),
    outcome: 'unreadable',
    asked: 1,
  },
  { name: 'no pull request', gh: answering('MERGED'), pr: false, outcome: 'no_pr', asked: 0 },
]

describe('a Start task marked done by hand (AC19)', () => {
  it.each(BY_HAND)('records $outcome for $name', async (row) => {
    const { taskId, projectId } = await inReview(BEFORE, SPEC, { pr: row.pr ?? true })
    ghImpl = row.gh

    const response = await markDone(taskId)

    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().state).toBe('done')
    expect(ghCalls).toEqual(
      row.asked === 0 ? [] : [['pr', 'view', '7', '--repo', 'owner/pay', '--json', 'state']],
    )
    expect((await taskRow(taskId)).start_result).toEqual({ outcome: row.outcome, ...SPEC })
    expect(await settingsNow(projectId)).toEqual(row.outcome === 'written' ? SPEC : BEFORE)
  })

  it.each([
    { name: 'a merged pull request', status: 200, merged: true, outcome: 'written' },
    { name: 'an open one', status: 200, merged: false, outcome: 'not_merged' },
    { name: 'a client that fails', status: 502, merged: false, outcome: 'unreadable' },
  ])('with no gh, records $outcome for $name', async ({ status, merged, outcome }) => {
    const sent: string[] = []
    const api = await buildTestApp({
      gh: null,
      credential: async () => 'ghp_test_token',
      githubFetch: async (url) => {
        sent.push(new URL(url).pathname)
        return Response.json(
          { state: merged ? 'closed' : 'open', merged, head: {}, message: 'no answer' },
          { status },
        )
      },
    })
    try {
      const { taskId, projectId } = await inReview(BEFORE, SPEC)

      const response = await api.inject({
        method: 'PATCH',
        url: `/api/tasks/${taskId}`,
        payload: { state: 'done' },
      })

      expect(response.statusCode, response.body).toBe(200)
      expect(sent).toEqual(['/repos/owner/pay/pulls/7'])
      expect((await taskRow(taskId)).start_result).toEqual({ outcome, ...SPEC })
      expect(await settingsNow(projectId)).toEqual(outcome === 'written' ? SPEC : BEFORE)
    } finally {
      await api.close()
    }
  })

  it('never uses the server’s gh on a hosted board with no saved token', async () => {
    const hosted = await buildTestApp({ gh, config: { authMode: 'hosted' } })
    try {
      const { taskId, projectId } = await inReview(BEFORE, SPEC)
      await addOwnerOf(projectId)
      const cookie = await signIn(hosted, 'owner@example.com')

      const response = await hosted.inject({
        method: 'PATCH',
        url: `/api/tasks/${taskId}`,
        payload: { state: 'done' },
        headers: { cookie },
      })

      expect(response.statusCode, response.body).toBe(200)
      expect(ghCalls).toEqual([])
      expect((await taskRow(taskId)).start_result).toEqual({ outcome: 'unreadable', ...SPEC })
    } finally {
      await hosted.close()
    }
  })

  it('answers 200 and writes once when the poller moves the card during the read', async () => {
    const { taskId, projectId } = await inReview(BEFORE, SPEC)
    ghImpl = async () => {
      ghImpl = answering('MERGED')
      await poll()
      return ok(JSON.stringify({ state: 'OPEN' }))
    }
    const keys = await published(async () => {
      expect((await markDone(taskId)).statusCode).toBe(200)
    })
    expect(keys).toEqual(['PAY'])
    expect((await taskRow(taskId)).start_result).toEqual({ outcome: 'written', ...SPEC })
    expect(await settingsNow(projectId)).toEqual(SPEC)
  })

  it('reads and records nothing from Failed', async () => {
    const { taskId, projectId } = await inReview(BEFORE, SPEC)
    await setState(taskId, 'failed')
    expect((await markDone(taskId)).statusCode).toBe(200)
    expect(ghCalls).toEqual([])
    expect((await taskRow(taskId)).start_result).toBeNull()
    expect(await settingsNow(projectId)).toEqual(BEFORE)
  })
})
