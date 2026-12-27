import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { publish } from '../../src/shared/bus.js'
import {
  addMember,
  builtinUserId,
  buildTestApp,
  closeTestDb,
  createProject,
  createRunner,
  createUser,
  getTestDb,
  resetDb,
} from './helpers.js'
import { seedTask } from './fixtures.js'

let app: FastifyInstance

beforeAll(async () => {
  app = await buildTestApp({ config: { authMode: 'hosted' } })
})
beforeEach(async () => {
  await resetDb()
  clock = 0
  numbers = 0
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()

let clock = 0
let numbers = 0
/** Each queued item is a second newer than the one before. */
const queuedAt = () => new Date(Date.UTC(2026, 9, 11, 10, 0, ++clock))

type Runner = Awaited<ReturnType<typeof createRunner>>

/** A owns P and Q; B is a member of P. */
async function world() {
  const a = await createUser('a@x.io')
  const b = await createUser('b@x.io')
  const p = await createProject('PAY', a.id)
  const q = await createProject('SHOP', a.id)
  await addMember(p, b.id)
  await db().updateTable('projects').set({ run_limit: 5 }).execute()
  return { a, b, p, q }
}

async function task(projectId: string, state: 'spec_draft' | 'ready' | 'running' | 'blocked') {
  return (await seedTask(db(), projectId, { state, number: ++numbers })).id
}

async function insertRun(values: {
  task_id?: string | null
  project_id?: string
  kind: 'spec' | 'delivery' | 'title' | 'help' | 'ideas' | 'mockup'
  mockup_request?: 'kits'
  started_by: string | null
  status?: 'queued' | 'running' | 'paused' | 'cancelled' | 'failed'
  runner_id?: string | null
  pending?: 'resume' | 'cleanup' | null
  spec_version?: number
}): Promise<string> {
  const at = queuedAt()
  const row = await db()
    .insertInto('runs')
    .values({
      task_id: values.task_id ?? null,
      number: ++numbers,
      status: 'queued',
      queued_at: values.kind === 'help' || values.kind === 'ideas' ? null : at,
      created_at: at,
      ...values,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/** A never-started spec run of a task in Spec draft. */
const queuedSpec = async (projectId: string, startedBy: string | null) =>
  insertRun({
    task_id: await task(projectId, 'spec_draft'),
    kind: 'spec',
    started_by: startedBy,
  })

async function insertHelp(
  runId: string,
  values: {
    subject?: object
    approvalId?: string
    status?: 'queued' | 'running' | 'stopped'
    runner_id?: string | null
  } = {},
): Promise<string> {
  const row = await db()
    .insertInto('helps')
    .values({
      run_id: runId,
      approval_id: values.approvalId ?? null,
      decision: values.approvalId === undefined ? 'proposal' : 'question',
      subject: values.subject === undefined ? null : JSON.stringify(values.subject),
      question_index: null,
      mode: values.approvalId === undefined ? 'advise' : 'suggest',
      status: values.status ?? 'queued',
      result: null,
      reason: null,
      phase_id: null,
      runner_id: values.runner_id ?? null,
      started_at: null,
      ended_at: null,
      last_heartbeat_at: null,
      created_at: queuedAt(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/** A help that makes a checkout of its own, with its help run. */
async function ownCheckoutHelp(projectId: string, startedBy: string) {
  const runId = await insertRun({
    task_id: await task(projectId, 'ready'),
    kind: 'help',
    started_by: startedBy,
  })
  return insertHelp(runId, { subject: { proposal_id: ZERO } })
}

const ideasRun = (projectId: string, startedBy: string) =>
  insertRun({ project_id: projectId, kind: 'ideas', started_by: startedBy })

const mockupRun = (projectId: string, startedBy: string) =>
  insertRun({
    project_id: projectId,
    kind: 'mockup',
    mockup_request: 'kits',
    started_by: startedBy,
  })

const ZERO = '00000000-0000-4000-8000-000000000000'

const post = (runner: Runner, url: string, payload?: object) =>
  app.inject({
    method: 'POST',
    url: `/api/runner${url}`,
    headers: runner.auth,
    ...(payload === undefined ? {} : { payload }),
  })

const LANES = {
  run: { url: '/claim', key: 'work' },
  help: { url: '/helps/claim', key: 'help' },
  ideas: { url: '/ideas/claim', key: 'ideas' },
  mockup: { url: '/mockups/claim', key: 'mockup' },
} as const

async function claim(runner: Runner, lane: keyof typeof LANES, waitMs = 0) {
  const { url, key } = LANES[lane]
  const response = await post(runner, url, {
    runner_id: 'ignored',
    wait_ms: waitMs,
    kinds: ['spec', 'delivery', 'title'],
  })
  expect(response.statusCode).toBe(200)
  return response.json()[key]
}

/** The id of what a lane hands over: the run, or the help; null for nothing. */
async function claimed(runner: Runner, lane: keyof typeof LANES): Promise<string | null> {
  const work = await claim(runner, lane)
  if (work === null) return null
  return lane === 'help' ? work.id : work.run.id
}

describe('work no runner holds (AC7)', () => {
  it('goes to a serving runner of its starter, past older work of others', async () => {
    const w = await world()
    const other = await queuedSpec(w.p, w.b.id)
    const run = await queuedSpec(w.p, w.a.id)
    const ideas = await ideasRun(w.p, w.a.id)
    const help = await ownCheckoutHelp(w.p, w.a.id)
    const bRunner = await createRunner(w.b.id)
    const narrow = await createRunner(w.a.id, { projects: [w.q] })
    const wide = await createRunner(w.a.id)

    expect(await claimed(bRunner, 'run')).toBe(other)
    expect(await claimed(bRunner, 'help')).toBeNull()
    expect(await claimed(bRunner, 'ideas')).toBeNull()
    for (const lane of ['run', 'help', 'ideas'] as const)
      expect(await claimed(narrow, lane)).toBeNull()
    expect(await claimed(wide, 'run')).toBe(run)
    expect(await claimed(wide, 'help')).toBe(help)
    expect(await claimed(wide, 'ideas')).toBe(ideas)
  })

  it('is not handed over once the starter has left the project', async () => {
    const w = await world()
    await queuedSpec(w.p, w.b.id)
    await ideasRun(w.p, w.b.id)
    await ownCheckoutHelp(w.p, w.b.id)
    await db().deleteFrom('project_members').where('user_id', '=', w.b.id).execute()
    const runner = await createRunner(w.b.id)

    for (const lane of ['run', 'help', 'ideas'] as const)
      expect(await claimed(runner, lane)).toBeNull()
  })

  it.each(['run', 'help', 'ideas'] as const)(
    'is not handed by the %s lane to a runner removed while its claim waited',
    async (lane) => {
      const w = await world()
      const runner = await createRunner(w.a.id)
      const waiting = claim(runner, lane, 1500)
      await new Promise((done) => setTimeout(done, 300))
      await db()
        .updateTable('runners')
        .set({ removed_at: new Date() })
        .where('id', '=', runner.id)
        .execute()
      if (lane === 'run') await queuedSpec(w.p, w.a.id)
      if (lane === 'help') await ownCheckoutHelp(w.p, w.a.id)
      if (lane === 'ideas') await ideasRun(w.p, w.a.id)
      await publish(
        db(),
        lane === 'help'
          ? { topic: 'help.queued', taskId: null }
          : { topic: 'run.queued', runId: ZERO },
      )

      expect(await waiting).toBeNull()
    },
  )
})

describe('a mockup run is routed as an ideas run is', () => {
  it('goes to a serving runner of its starter alone, who is the runner it records', async () => {
    const w = await world()
    const run = await mockupRun(w.p, w.a.id)
    const bRunner = await createRunner(w.b.id)
    const narrow = await createRunner(w.a.id, { projects: [w.q] })
    const wide = await createRunner(w.a.id)

    expect(await claimed(bRunner, 'mockup')).toBeNull()
    expect(await claimed(narrow, 'mockup')).toBeNull()
    expect(await claimed(wide, 'mockup')).toBe(run)
    const row = await db()
      .selectFrom('runs')
      .select('runner_id')
      .where('id', '=', run)
      .executeTakeFirstOrThrow()
    expect(row.runner_id).toBe(wide.id)
  })

  it('is not handed over once the starter has left the project', async () => {
    const w = await world()
    await mockupRun(w.p, w.b.id)
    await db().deleteFrom('project_members').where('user_id', '=', w.b.id).execute()
    const runner = await createRunner(w.b.id)

    expect(await claimed(runner, 'mockup')).toBeNull()
  })

  it('is not handed to a runner removed while its claim waited', async () => {
    const w = await world()
    const runner = await createRunner(w.a.id)
    const waiting = claim(runner, 'mockup', 1500)
    await new Promise((done) => setTimeout(done, 300))
    await db()
      .updateTable('runners')
      .set({ removed_at: new Date() })
      .where('id', '=', runner.id)
      .execute()
    await mockupRun(w.p, w.a.id)
    await publish(db(), { topic: 'run.queued', runId: ZERO })

    expect(await waiting).toBeNull()
  })

  it('leaves the holder its ended run', async () => {
    const w = await world()
    const l = await createRunner(w.a.id)
    const run = await insertRun({
      project_id: w.p,
      kind: 'mockup',
      mockup_request: 'kits',
      started_by: w.a.id,
      status: 'failed',
      runner_id: l.id,
    })

    expect((await post(l, '/mockups/ended', { run_ids: [run] })).json()).toEqual({ ended: [run] })
  })
})

describe('held work (AC8, AC9)', () => {
  /** A's delivery run, blocked and then held by L, with D a second runner of A. */
  async function paused() {
    const w = await world()
    const l = await createRunner(w.a.id, { name: 'L' })
    const d = await createRunner(w.a.id, { name: 'D' })
    const taskId = await task(w.p, 'blocked')
    await db()
      .insertInto('specs')
      .values({ task_id: taskId, version: 1, body_md: 'b', status: 'approved', criteria: null })
      .execute()
    const runId = await insertRun({
      task_id: taskId,
      kind: 'delivery',
      started_by: w.a.id,
      status: 'paused',
      runner_id: l.id,
      spec_version: 1,
    })
    await db().updateTable('runs').set({ queued_at: null }).where('id', '=', runId).execute()
    await db()
      .insertInto('project_links')
      .values({ project_id: w.p, linked_project_id: w.q, note: 'shared' })
      .execute()
    // Narrowed after L took the run: what it holds stays its own.
    await db().updateTable('runners').set({ all_projects: false }).where('id', '=', l.id).execute()
    return { ...w, l, d, runId, taskId }
  }

  const queue = (runId: string, pending: 'resume' | 'cleanup') =>
    db()
      .updateTable('runs')
      .set({
        status: pending === 'resume' ? 'queued' : 'cancelled',
        pending,
        queued_at: queuedAt(),
      })
      .where('id', '=', runId)
      .execute()

  it('gives a resume and a cleanup to the holder alone, with the project’s links', async () => {
    const s = await paused()
    await queue(s.runId, 'resume')
    expect(await claimed(s.d, 'run')).toBeNull()
    const resume = await claim(s.l, 'run')
    expect(resume).toMatchObject({ kind: 'resume', run: { id: s.runId } })
    expect(resume.run.links.map((link: { key: string }) => link.key)).toEqual(['SHOP'])

    await queue(s.runId, 'cleanup')
    expect(await claimed(s.d, 'run')).toBeNull()
    expect(await claim(s.l, 'run')).toMatchObject({ kind: 'cleanup', run: { id: s.runId } })
  })

  it('gives a question’s help to the holder, whoever asked', async () => {
    const s = await paused()
    const approval = await db()
      .insertInto('approval_requests')
      .values({
        run_id: s.runId,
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
    const help = await insertHelp(s.runId, { approvalId: approval.id })
    const bRunner = await createRunner(s.b.id)

    expect(await claimed(bRunner, 'help')).toBeNull()
    expect(await claimed(s.d, 'help')).toBeNull()
    expect(await claimed(s.l, 'help')).toBe(help)
  })

  it('gives a help that reads the paused worktree to the holder', async () => {
    const s = await paused()
    const helpRun = await insertRun({ task_id: s.taskId, kind: 'help', started_by: s.b.id })
    const help = await insertHelp(helpRun, {
      subject: { run_id: s.runId, task_state: 'blocked' },
    })
    const bRunner = await createRunner(s.b.id)

    expect(await claimed(bRunner, 'help')).toBeNull()
    expect(await claimed(s.d, 'help')).toBeNull()
    expect(await claimed(s.l, 'help')).toBe(help)
  })

  it('gives a help that makes its own checkout to the asker’s runner (AC9)', async () => {
    const w = await world()
    const aRunner = await createRunner(w.a.id)
    const bRunner = await createRunner(w.b.id)
    const help = await ownCheckoutHelp(w.p, w.b.id)

    expect(await claimed(aRunner, 'help')).toBeNull()
    expect(await claimed(bRunner, 'help')).toBe(help)
  })
})

describe('a run no signed-in person started (AC10)', () => {
  it.each(['nobody', 'the built-in user'])('started by %s is claimed by no runner', async (who) => {
    const w = await world()
    const builtin = await builtinUserId()
    await addMember(w.p, builtin)
    const starter = who === 'nobody' ? null : builtin
    await queuedSpec(w.p, starter)
    const runners = await Promise.all([w.a.id, w.b.id, builtin].map((id) => createRunner(id)))

    for (const runner of runners) expect(await claimed(runner, 'run')).toBeNull()
  })
})

/** Everything a claim writes, to show a refused runner changed none of it. */
const snapshot = async () => ({
  runs: await db().selectFrom('runs').selectAll().orderBy('id').execute(),
  helps: await db().selectFrom('helps').selectAll().orderBy('id').execute(),
  tokens: await db().selectFrom('run_tokens').selectAll().execute(),
})

interface Held {
  run: string
  help: string
  endedHelpRun: string
  ideas: string
  endedIdeas: string
  mockup: string
  endedMockup: string
  /** The runner that holds it all, for a body that names it. */
  holder: string
}

const ROUTES: {
  url: (held: Held) => string
  body?: (held: Held) => object
  status: number
  answer?: (held: Held) => object
}[] = [
  {
    url: () => '/heartbeat',
    body: (h) => ({ runner_id: 'x', run_ids: [h.run] }),
    status: 200,
    answer: (h) => ({ cancel: [h.run], pause: [] }),
  },
  {
    url: () => '/helps/heartbeat',
    body: (h) => ({ runner_id: 'x', help_ids: [h.help] }),
    status: 200,
    answer: (h) => ({ stop: [h.help] }),
  },
  {
    url: () => '/ideas/heartbeat',
    body: (h) => ({ runner_id: 'x', run_ids: [h.ideas] }),
    status: 200,
    answer: (h) => ({ stop: [h.ideas] }),
  },
  {
    url: () => '/helps/ended',
    body: (h) => ({ run_ids: [h.endedHelpRun] }),
    status: 200,
    answer: () => ({ ended: [] }),
  },
  {
    url: () => '/ideas/ended',
    body: (h) => ({ run_ids: [h.endedIdeas] }),
    status: 200,
    answer: () => ({ ended: [] }),
  },
  { url: (h) => `/runs/${h.run}/tokens`, status: 404 },
  { url: (h) => `/helps/${h.help}/tokens`, status: 404 },
  { url: (h) => `/ideas/${h.ideas}/tokens`, status: 404 },
  { url: (h) => `/helps/${h.help}/fail`, body: () => ({ reason: 'r' }), status: 404 },
  { url: (h) => `/ideas/${h.ideas}/fail`, body: () => ({ reason: 'r' }), status: 404 },
  { url: (h) => `/helps/${h.help}/release`, body: () => ({ runner_id: 'x' }), status: 404 },
  { url: (h) => `/ideas/${h.ideas}/release`, body: () => ({ runner_id: 'x' }), status: 404 },
  // A mockup run's bodies name the holder: the key, not the body, says who calls.
  {
    url: () => '/mockups/heartbeat',
    body: (h) => ({ runner_id: h.holder, run_ids: [h.mockup] }),
    status: 200,
    answer: (h) => ({ stop: [h.mockup] }),
  },
  {
    url: () => '/mockups/ended',
    body: (h) => ({ run_ids: [h.endedMockup] }),
    status: 200,
    answer: () => ({ ended: [] }),
  },
  { url: (h) => `/mockups/${h.mockup}/tokens`, status: 404 },
  { url: (h) => `/mockups/${h.mockup}/fail`, body: () => ({ reason: 'r' }), status: 404 },
  {
    url: (h) => `/mockups/${h.mockup}/release`,
    body: (h) => ({ runner_id: h.holder }),
    status: 404,
  },
]

describe('another runner’s work (AC11)', () => {
  it.each(ROUTES.map((route, index) => ({ ...route, index, name: route.url(NAMES) })))(
    '$name changes nothing of the holder’s',
    async (route) => {
      const w = await world()
      const l = await createRunner(w.a.id, { name: 'L' })
      const m = await createRunner(w.a.id, { name: 'M' })
      const run = await queuedSpec(w.p, w.a.id)
      const help = await ownCheckoutHelp(w.p, w.a.id)
      const ideas = await ideasRun(w.p, w.a.id)
      const mockup = await mockupRun(w.p, w.a.id)
      for (const lane of ['run', 'help', 'ideas', 'mockup'] as const) await claim(l, lane)
      const endedMockup = await insertRun({
        project_id: w.q,
        kind: 'mockup',
        mockup_request: 'kits',
        started_by: w.a.id,
        status: 'failed',
        runner_id: l.id,
      })
      const helpRun = await insertRun({
        task_id: await task(w.p, 'ready'),
        kind: 'help',
        started_by: w.a.id,
        status: 'cancelled',
      })
      await insertHelp(helpRun, { status: 'stopped', runner_id: l.id })
      const endedIdeas = await insertRun({
        project_id: w.q,
        kind: 'ideas',
        started_by: w.a.id,
        status: 'failed',
        runner_id: l.id,
      })
      const held = {
        run,
        help,
        endedHelpRun: helpRun,
        ideas,
        endedIdeas,
        mockup,
        endedMockup,
        holder: l.id,
      }
      const before = await snapshot()

      const response = await post(m, route.url(held), route.body?.(held))

      expect(response.statusCode).toBe(route.status)
      if (route.answer !== undefined) expect(response.json()).toEqual(route.answer(held))
      expect(await snapshot()).toEqual(before)
    },
  )

  it('leaves the holder its ended work', async () => {
    const w = await world()
    const l = await createRunner(w.a.id)
    const helpRun = await insertRun({
      task_id: await task(w.p, 'ready'),
      kind: 'help',
      started_by: w.a.id,
      status: 'cancelled',
    })
    await insertHelp(helpRun, { status: 'stopped', runner_id: l.id })
    const ideas = await insertRun({
      project_id: w.p,
      kind: 'ideas',
      started_by: w.a.id,
      status: 'failed',
      runner_id: l.id,
    })

    expect((await post(l, '/helps/ended', { run_ids: [helpRun] })).json()).toEqual({
      ended: [helpRun],
    })
    expect((await post(l, '/ideas/ended', { run_ids: [ideas] })).json()).toEqual({
      ended: [ideas],
    })
  })
})

const NAMES: Held = {
  run: ':id',
  help: ':id',
  endedHelpRun: ':id',
  ideas: ':id',
  endedIdeas: ':id',
  mockup: ':id',
  endedMockup: ':id',
  holder: ':id',
}
