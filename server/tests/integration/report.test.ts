import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  addMember,
  builtinUserId,
  buildTestApp,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { seedTask } from './fixtures.js'
import type {
  ApprovalKind,
  ApprovalStatus,
  FailureCause,
  RunKind,
  RunStatus,
  TaskState,
} from '../../src/shared/vocabulary.js'

const apps: FastifyInstance[] = []
beforeEach(async () => {
  await resetDb()
  tasks = 0
})
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})
afterAll(closeTestDb)
const db = () => getTestDb()

const HOUR = 3_600_000
const h = (n: number) => new Date(Date.parse('2026-03-01T00:00:00Z') + n * HOUR)
const RANGE = `from=${h(0).toISOString()}&to=${h(1000).toISOString()}`

let tasks = 0
const project = async (key = 'PAY') => createProject(key, await builtinUserId())
const task = async (projectId: string, state: TaskState = 'done') =>
  (await seedTask(db(), projectId, { state, number: ++tasks })).id

interface Run {
  kind?: RunKind
  number?: number
  status?: RunStatus
  pr?: number
  continues?: number
  note?: string
  reason?: string
  created?: number
  ended?: number | null
  projectId?: string
}

async function run(taskId: string | null, over: Run = {}): Promise<string> {
  const kind = over.kind ?? 'delivery'
  const row = await db()
    .insertInto('runs')
    .values({
      task_id: taskId,
      project_id: over.projectId ?? null,
      kind,
      number: over.number ?? 1,
      spec_version: kind === 'delivery' ? 1 : null,
      status: over.status ?? 'succeeded',
      pr_number: over.pr ?? null,
      continues_run: over.continues ?? null,
      note: over.note ?? null,
      failure_reason: over.reason ?? null,
      created_at: h(over.created ?? 1),
      ended_at: over.ended === null ? null : h(over.ended ?? over.created ?? 1),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

const pullResult = (projectId: string, pr: number, result: 'merged' | 'closed', at: number) =>
  db()
    .insertInto('pull_results')
    .values({ project_id: projectId, pr_number: pr, result, at: h(at) })
    .execute()

/** A task merged at hour `at` through pull request `pr`, with its one delivery run. */
async function mergedTask(projectId: string, pr: number, at: number): Promise<string> {
  const id = await task(projectId)
  await run(id, { pr })
  await pullResult(projectId, pr, 'merged', at)
  return id
}

const spec = (taskId: string, version: number, created: number, approved: number | null) =>
  db()
    .insertInto('specs')
    .values({
      task_id: taskId,
      version,
      body_md: 's',
      criteria: null,
      status: approved === null ? 'draft' : 'approved',
      approved_at: approved === null ? null : h(approved),
      created_at: h(created),
    })
    .execute()

const request = (
  runId: string,
  kind: ApprovalKind,
  answered: number | null,
  over: { status?: ApprovalStatus; option?: string; questions?: number; created?: number } = {},
) =>
  db()
    .insertInto('approval_requests')
    .values({
      run_id: runId,
      phase_id: null,
      kind,
      question: 'q',
      options: '[]',
      recommendation: null,
      context_md: null,
      status: over.status ?? (answered === null ? 'open' : 'answered'),
      answer:
        answered === null
          ? null
          : JSON.stringify(over.option === undefined ? { text: 't' } : { option_id: over.option }),
      checkpoint: null,
      questions:
        over.questions === undefined
          ? null
          : JSON.stringify(Array.from({ length: over.questions }, (_, i) => ({ id: `q${i + 1}` }))),
      created_at: h(over.created ?? 0),
      answered_at: answered === null ? null : h(answered),
    })
    .execute()

const failure = (runId: string, cause: FailureCause, at: number, final = true) =>
  db()
    .insertInto('run_failures')
    .values({ run_id: runId, final, cause, reason: 'r', created_at: h(at) })
    .execute()

const price = () =>
  db()
    .insertInto('prices')
    .values({
      model: 'm',
      effective_from: '2026-01-01',
      input: 0,
      output: 1,
      cache_read: 0,
      cache_write: 0,
      cache_write_5m: 0,
    })
    .execute()

/** An event costing `usd` dollars at the price above. */
const event = (runId: string, at: number, usd: number, model = 'm') =>
  db()
    .insertInto('events')
    .values({
      id: crypto.randomUUID(),
      run_id: runId,
      phase_id: null,
      ts: h(at),
      type: 'message',
      agent: 'builder',
      model,
      tool: null,
      target: null,
      status: null,
      duration_ms: null,
      input: 0,
      output: usd * 1_000_000,
      cache_read: 0,
      cache_write: 0,
      payload: '{}',
    })
    .execute()

async function local(): Promise<FastifyInstance> {
  const app = await buildTestApp()
  apps.push(app)
  return app
}

async function report(query = '', key = 'PAY') {
  const app = await local()
  const response = await app.inject({ method: 'GET', url: `/api/projects/${key}/report?${query}` })
  expect(response.statusCode).toBe(200)
  return response.json()
}

describe('GET /api/projects/:key/report', () => {
  it('includes exactly what is from `from` up to, not at, `to` (AC1)', async () => {
    const id = await project()
    await price()
    const runId = await run(await task(id))
    for (const [at, usd] of [
      [9, 1],
      [10, 2],
      [11, 4],
      [20, 8],
      [21, 16],
    ] as const)
      await event(runId, at, usd)

    const from = `from=${h(10).toISOString()}`
    const to = `to=${h(20).toISOString()}`
    const spend = async (query: string) => (await report(query)).totalSpend.usd
    expect(await spend(`${from}&${to}`)).toBe(6)
    expect(await spend(from)).toBe(30)
    expect(await spend(to)).toBe(7)
    expect(await spend('')).toBe(31)
  })

  it.each([
    'from=yesterday',
    'from=2026-03-01',
    'to=2026-02-30T00:00:00Z',
    'from=2026-03-01T00:00:00Z&to=2026-03-01T00:00:00Z',
    'since=2026-03-01T00:00:00Z',
  ])('answers 400 validation_error to %s (AC1)', async (query) => {
    await project()
    const app = await local()
    const response = await app.inject({ method: 'GET', url: `/api/projects/PAY/report?${query}` })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
  })

  it('gives a non-member of a hosted board the unknown project’s 404 (AC2)', async () => {
    const member = await createUser('a@example.com')
    const outsider = await createUser('b@example.com')
    await addMember(await project(), member.id)
    const app = await buildTestApp({ config: { authMode: 'hosted' } })
    apps.push(app)
    const ask = async (email: string, key: string) =>
      app.inject({
        method: 'GET',
        url: `/api/projects/${key}/report`,
        headers: { cookie: await signIn(app, email) },
      })

    expect((await ask(member.email, 'PAY')).statusCode).toBe(200)
    const hidden = await ask(outsider.email, 'PAY')
    const unknown = await ask(member.email, 'NOPE')
    expect([hidden.statusCode, unknown.statusCode]).toEqual([404, 404])
    expect(hidden.json()).toEqual({ error: 'not_found', message: 'No project PAY' })
    expect(unknown.json()).toEqual({ error: 'not_found', message: 'No project NOPE' })
  })

  it('answers 404 to an unknown project on a local board', async () => {
    const app = await local()
    const response = await app.inject({ method: 'GET', url: '/api/projects/NOPE/report' })
    expect(response.json()).toEqual({ error: 'not_found', message: 'No project NOPE' })
  })

  it('rates the pull requests the background reading found (AC6)', async () => {
    const id = await project()
    const stands: Record<string, { state: string; mergedAt?: Date; closedAt?: Date }> = {
      '1': { state: 'MERGED', mergedAt: h(5) },
      '2': { state: 'CLOSED', closedAt: h(6) },
      '3': { state: 'OPEN' },
      '5': { state: 'MERGED', mergedAt: h(5000) },
    }
    const shared = await task(id)
    await run(shared, { pr: 1 })
    await run(shared, { pr: 1, number: 2, continues: 1, created: 2 })
    for (const pr of [2, 3, 4, 5]) await run(await task(id, 'review'), { pr })
    const app = await buildTestApp({
      gh: async (args) => {
        const stand = stands[args[2] ?? '']
        return stand === undefined
          ? { code: 1, stdout: '', stderr: 'HTTP 502' }
          : { code: 0, stdout: JSON.stringify(stand), stderr: '' }
      },
    })
    apps.push(app)
    await app.pullResults.pass()

    const response = await app.inject({ method: 'GET', url: `/api/projects/PAY/report?${RANGE}` })
    expect(response.json().pullRequestMergeRate).toEqual({
      count: 1,
      of: 2,
      rate: 0.5,
      unknown: 1,
    })
  })

  it('rates the tasks whose delivery ended, each dated by what ended it (AC7)', async () => {
    const id = await project()
    await mergedTask(id, 1, 5)
    await run(await task(id, 'failed'), { status: 'failed' })
    const byHand = await task(id, 'done')
    await run(byHand, { pr: 2 })
    await pullResult(id, 2, 'closed', 6)
    // Open ones are only known from a pass, so this one reads as unknown in a card in Review.
    await run(await task(id, 'review'), { pr: 3 })
    await run(await task(id, 'running'), { status: 'running', ended: null })
    await run(await task(id, 'done'), { kind: 'spec' })
    await run(await task(id, 'failed'), { pr: 4 })
    const lastInside = await task(id, 'failed')
    await run(lastInside, { status: 'failed', created: -20 })
    await run(lastInside, { status: 'failed', number: 2, created: 7 })
    const allBefore = await task(id, 'failed')
    await run(allBefore, { status: 'failed', created: -20 })
    await db()
      .updateTable('tasks')
      .set({ updated_at: h(50) })
      .where('id', '=', allBefore)
      .execute()

    const body = await report(RANGE)
    // Merged, two failed and the one closed by hand; the unreadable one is counted apart.
    expect(body.taskDeliveryRate).toEqual({ count: 1, of: 4, rate: 0.25, unknown: 1 })
    expect(body.withoutSendBack.of).toBe(1)
  })

  it('gives send-backs per merged task and the share with none (AC8)', async () => {
    const id = await project()
    const failedFirst = await task(id)
    await run(failedFirst, { status: 'failed' })
    await run(failedFirst, { number: 2, pr: 1, created: 2 })
    const once = await task(id)
    await run(once, { pr: 2 })
    await run(once, { number: 2, pr: 2, continues: 1, created: 2 })
    const twice = await task(id)
    await run(twice, { pr: 3 })
    await run(twice, { number: 2, pr: 3, continues: 1, created: 2, status: 'failed' })
    await run(twice, { number: 3, pr: 3, continues: 2, created: 3 })
    const reopened = await task(id)
    await run(reopened, { pr: 4 })
    await run(reopened, { number: 2, pr: 5, created: 4 })
    for (const pr of [1, 2, 3, 5]) await pullResult(id, pr, 'merged', 9)
    await pullResult(id, 4, 'closed', 2)

    const body = await report(RANGE)
    expect(body.perTask.sendBacks).toBe(1)
    expect(body.withoutSendBack).toEqual({ count: 1, of: 4, rate: 0.25 })
  })

  it('gives redrafts, plan change requests and questions per task (AC9)', async () => {
    const id = await project()
    const one = await mergedTask(id, 1, 9)
    const first = await run(one, { kind: 'spec' })
    await run(one, { kind: 'spec', number: 2, note: 'shorter' })
    await run(one, { kind: 'spec', number: 3, note: 'again' })
    await request(first, 'plan', 1)
    await request(first, 'plan', 1, { option: 'approve' })
    await request(first, 'question', null)
    await request(first, 'questions', 1, { questions: 3 })
    await request(first, 'out_of_plan', 1)
    await request(first, 'migration', 1)
    await request(first, 'proposal', 1)

    const { perTask } = await report(RANGE)
    expect(perTask).toMatchObject({ redrafts: 2, planChanges: 1, questions: 4 })
  })

  it('takes time to merge from the first approval, as a median (AC10)', async () => {
    const id = await project()
    const two = await mergedTask(id, 1, 10)
    await spec(two, 1, 0, 8)
    const ten = await mergedTask(id, 2, 10)
    await spec(ten, 1, 0, 0)
    await spec(ten, 2, 1, 5)
    await spec(await mergedTask(id, 3, 30), 1, 0, 0)
    await spec(await mergedTask(id, 4, 5000), 1, 0, 0)

    expect((await report(RANGE)).timeToMergeMs).toBe(10 * HOUR)
  })

  it('costs a merged pull request over its tasks’ whole runs, and the spend in range (AC11)', async () => {
    const id = await project()
    const other = await project('OTH')
    await price()
    const one = await mergedTask(id, 1, 5)
    const two = await mergedTask(id, 2, 5)
    const draft = await run(one, { kind: 'spec' })
    const failed = await run(one, { number: 2, status: 'failed' })
    const delivery = await run(two, { number: 2 })
    const help = await run(two, { kind: 'help' })
    await event(draft, -100, 1) // before the range
    await event(failed, 2, 2)
    await event(delivery, 3, 4)
    await event(help, 4, 5)
    await event(await run(await task(id, 'backlog')), 2, 8)
    await event(await run(null, { kind: 'ideas', projectId: id }), 2, 16)
    await event(await run(null, { kind: 'help', projectId: id }), 2, 32)
    await event(await run(await task(other), {}), 2, 64)

    let body = await report(RANGE)
    expect(body.costPerMergedPullRequest).toEqual({ usd: 6, complete: true })
    expect(body.totalSpend).toEqual({ usd: 67, complete: true })

    await event(delivery, 3, 1, 'unpriced')
    body = await report(RANGE)
    expect(body.costPerMergedPullRequest).toEqual({ usd: 6, complete: false })
    expect(body.totalSpend).toEqual({ usd: 67, complete: false })
  })

  it('adds up each merged task’s waiting on each line (AC12, AC13, AC14)', async () => {
    const id = await project()
    const one = await task(id)
    const draft = await run(one, { kind: 'spec', created: 0, ended: 0 })
    await run(one, { kind: 'spec', number: 2, note: 'x', created: 2, ended: 3 })
    await spec(one, 1, 0, null)
    await spec(one, 2, 3, 4)
    await run(one, { pr: 1, created: 100, ended: 100 })
    await run(one, {
      number: 2,
      pr: 1,
      continues: 1,
      status: 'failed',
      created: 105,
      ended: 106,
    })
    await pullResult(id, 1, 'merged', 109)
    await request(draft, 'question', 1)
    await request(draft, 'out_of_plan', 2)
    await request(draft, 'question', 60)
    await request(draft, 'question', null, { status: 'withdrawn' })
    await request(draft, 'out_of_plan', 5, { created: 5, option: 'allow' })

    expect((await report(RANGE)).waiting).toEqual({
      requestsMs: 51 * HOUR,
      specGateMs: 3 * HOUR,
      reviewMs: 8 * HOUR,
      totalMs: 62 * HOUR,
    })
  })

  it('counts failed runs by cause, and cancelled ones apart (AC16)', async () => {
    const id = await project()
    const failed = await task(id, 'failed')
    await failure(await run(failed, { status: 'failed' }), 'verify_failed', 1)
    await run(failed, { status: 'failed' })
    await run(failed, { kind: 'spec', reason: 'it broke' })
    await failure(await run(failed, { pr: 1, reason: 'closed' }), 'pr_closed', 2)
    await pullResult(id, 1, 'closed', 2)
    await run(await task(id, 'done'), { pr: 2 })
    await pullResult(id, 2, 'closed', 3)
    const backlog = await task(id, 'backlog')
    await failure(await run(backlog, { status: 'cancelled' }), 'cancelled', 1)
    await run(backlog, { kind: 'spec', status: 'cancelled' })
    await failure(await run(backlog), 'attempt_limit', 1, false)
    await run(backlog, { kind: 'title', status: 'failed' })
    await run(backlog, { status: 'failed', created: 5000 })

    const body = await report(RANGE)
    expect(body.failures).toEqual([
      { cause: 'other', count: 2 },
      { cause: 'pr_closed', count: 2 },
      { cause: 'verify_failed', count: 1 },
    ])
    expect(body.cancelled).toBe(2)
  })

  it('answers null for every figure of a project with no runs (AC17)', async () => {
    await project()
    expect(await report()).toEqual({
      pullRequestMergeRate: { count: 0, of: 0, rate: null, unknown: 0 },
      taskDeliveryRate: { count: 0, of: 0, rate: null, unknown: 0 },
      withoutSendBack: { count: 0, of: 0, rate: null },
      perTask: { sendBacks: null, redrafts: null, planChanges: null, questions: null },
      timeToMergeMs: null,
      waiting: { requestsMs: null, specGateMs: null, reviewMs: null, totalMs: null },
      costPerMergedPullRequest: { usd: null, complete: true },
      totalSpend: { usd: 0, complete: true },
      failures: [],
      cancelled: 0,
    })
  })
})
