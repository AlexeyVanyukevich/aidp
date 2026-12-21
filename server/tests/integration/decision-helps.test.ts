import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { registerBoardTools } from '../../src/modules/mcp/board-tools.js'
import { GOOD_SPEC, seedProject, seedQueuedRun, seedTask } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import type { TaskState } from '../../src/shared/vocabulary.js'

let app: FastifyInstance
beforeAll(async () => {
  app = await buildTestApp()
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()

async function card(state: TaskState, versions = 3): Promise<string> {
  const project = await seedProject(db())
  const task = await seedTask(db(), project.id, { state })
  for (let version = 1; version <= versions; version++)
    await db()
      .insertInto('specs')
      .values({
        task_id: task.id,
        version,
        body_md: GOOD_SPEC,
        status: version === versions ? 'draft' : 'superseded',
        criteria: null,
        approved_at: null,
      })
      .execute()
  return task.id
}

const ask = (taskId: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/tasks/${taskId}/helps`, payload })
const helpRuns = (taskId: string) =>
  db()
    .selectFrom('runs')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('kind', '=', 'help')
    .execute()
const helpRows = (taskId: string) =>
  db()
    .selectFrom('helps')
    .innerJoin('runs', 'runs.id', 'helps.run_id')
    .selectAll('helps')
    .where('runs.task_id', '=', taskId)
    .execute()
const REVIEW = { decision: 'spec_review', mode: 'review' }

describe('POST /api/tasks/:id/helps', () => {
  it('queues a help run and a help with the subject (AC5)', async () => {
    const taskId = await card('spec_review')
    const response = await ask(taskId, REVIEW)
    expect(response.statusCode).toBe(201)
    const runs = await helpRuns(taskId)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ number: 1, status: 'queued', queued_at: null })
    const [help] = await helpRows(taskId)
    expect(help).toMatchObject({
      status: 'queued',
      decision: 'spec_review',
      subject: { spec_version: 3 },
    })
    expect(response.json()).toMatchObject({ id: help!.id, decision: 'spec_review' })
  })

  it('answers with the help already in flight (AC6, AC37)', async () => {
    const taskId = await card('spec_review')
    const [first, second] = await Promise.all([ask(taskId, REVIEW), ask(taskId, REVIEW)])
    expect(second.json().id).toBe(first.json().id)
    expect(await helpRuns(taskId)).toHaveLength(1)
  })

  const refused: {
    name: string
    state: TaskState
    body: Record<string, unknown>
    status: number
    field?: string
    reason?: string
  }[] = [
    {
      name: 'a decision not offered',
      state: 'running',
      body: { decision: 'mark_done', mode: 'check' },
      status: 409,
      reason: 'not_offered',
    },
    {
      name: 'a mode of another decision',
      state: 'spec_review',
      body: { decision: 'spec_review', mode: 'recommend' },
      status: 400,
      field: 'mode',
    },
    {
      name: 'the question decision',
      state: 'spec_review',
      body: { decision: 'question', mode: 'suggest' },
      status: 400,
      field: 'decision',
    },
    {
      name: 'an unknown decision',
      state: 'spec_review',
      body: { decision: 'nope', mode: 'review' },
      status: 400,
      field: 'decision',
    },
    { name: 'an unknown field', state: 'spec_review', body: { ...REVIEW, extra: 1 }, status: 400 },
  ]
  it.each(refused)('refuses $name (AC7)', async ({ state, body, status, field, reason }) => {
    const taskId = await card(state)
    const response = await ask(taskId, body)
    expect(response.statusCode).toBe(status)
    const text = JSON.stringify(response.json())
    if (field !== undefined) expect(text).toContain(field)
    if (reason !== undefined) expect(response.json().details.reason).toBe(reason)
    expect(await helpRuns(taskId)).toHaveLength(0)
  })
})

describe('settling helps', () => {
  it('stops a queued review and cancels its run when a version is saved (AC22)', async () => {
    const taskId = await card('spec_review')
    await ask(taskId, REVIEW)
    const saved = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/specs`,
      payload: { body_md: GOOD_SPEC + '\nmore' },
    })
    expect(saved.statusCode).toBeLessThan(300)
    const [help] = await helpRows(taskId)
    expect(help!.status).toBe('stopped')
    expect((await helpRuns(taskId))[0]!.status).toBe('cancelled')
  })

  it('leaves no live review when Approve races a request (AC37)', async () => {
    const taskId = await card('spec_review')
    const spec = await db()
      .selectFrom('specs')
      .select('id')
      .where('task_id', '=', taskId)
      .where('version', '=', 3)
      .executeTakeFirstOrThrow()
    const [post] = await Promise.all([
      ask(taskId, REVIEW),
      app.inject({ method: 'POST', url: `/api/specs/${spec.id}/approve` }),
    ])
    expect([201, 409]).toContain(post.statusCode)
    const live = (await helpRows(taskId)).filter((help) =>
      ['queued', 'running'].includes(help.status),
    )
    expect(live).toHaveLength(0)
  })

  it('retires a succeeded help when its subject stops standing, and does not list it (AC24)', async () => {
    const taskId = await card('spec_review')
    const created = (await ask(taskId, REVIEW)).json()
    await db()
      .updateTable('helps')
      .set({ status: 'succeeded' })
      .where('id', '=', created.id)
      .execute()
    expect((await app.inject({ url: `/api/tasks/${taskId}/helps` })).json()).toHaveLength(1)
    await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/specs`,
      payload: { body_md: GOOD_SPEC + '\nx' },
    })
    expect((await app.inject({ url: `/api/tasks/${taskId}/helps` })).json()).toHaveLength(0)
    const row = (await helpRows(taskId))[0]!
    expect(row.retired_at).not.toBeNull()
  })

  it('lists only the latest review when an older one succeeded for a stale version (AC25)', async () => {
    const taskId = await card('spec_review', 2)
    const old = (await ask(taskId, REVIEW)).json()
    await db().updateTable('helps').set({ status: 'succeeded' }).where('id', '=', old.id).execute()
    await db().updateTable('runs').set({ status: 'succeeded' }).where('kind', '=', 'help').execute()
    await db().updateTable('helps').set({ retired_at: null }).execute()
    await db()
      .insertInto('specs')
      .values({
        task_id: taskId,
        version: 3,
        body_md: 'x',
        status: 'draft',
        criteria: null,
        approved_at: null,
      })
      .execute()
    const run = await db()
      .insertInto('runs')
      .values({ task_id: taskId, kind: 'help', number: 2, status: 'failed', queued_at: null })
      .returning('id')
      .executeTakeFirstOrThrow()
    const failed = await db()
      .insertInto('helps')
      .values({
        run_id: run.id,
        approval_id: null,
        decision: 'spec_review',
        subject: JSON.stringify({ spec_version: 3 }),
        question_index: null,
        mode: 'review',
        status: 'failed',
        result: null,
        reason: 'x',
        phase_id: null,
        runner_id: null,
        started_at: null,
        ended_at: null,
        last_heartbeat_at: null,
        created_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const listed = (await app.inject({ url: `/api/tasks/${taskId}/helps` })).json()
    expect(listed.map((help: { id: string }) => help.id)).toEqual([failed.id])
  })
})

describe('the pull request review', () => {
  const PR = { decision: 'pull_request', mode: 'code_review' }

  /** A card in Review whose delivery run opened pull request #7, or none. */
  async function inReview(overrides: { pr?: number | null; branch?: string | null } = {}) {
    const ids = await seedQueuedRun(db(), { state: 'review' })
    const pr = overrides.pr === undefined ? 7 : overrides.pr
    await db()
      .updateTable('runs')
      .set({
        status: 'succeeded',
        queued_at: null,
        pr_number: pr,
        pr_url: pr === null ? null : `https://github.com/owner/pay/pull/${pr}`,
        branch: overrides.branch ?? null,
      })
      .where('id', '=', ids.runId)
      .execute()
    return ids
  }

  const claim = async () =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/runner/helps/claim',
        headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
        payload: { runner_id: 'r1', wait_ms: 0 },
      })
    ).json().help as Record<string, any> | null

  it('queues a help run and a help whose subject is the latest delivery run (AC6)', async () => {
    const { taskId, runId } = await inReview()
    const response = await ask(taskId, PR)
    expect(response.statusCode).toBe(201)
    expect(await helpRuns(taskId)).toHaveLength(1)
    const [help] = await helpRows(taskId)
    expect(help).toMatchObject({ status: 'queued', subject: { pr_run_id: runId } })
    expect(response.json()).toMatchObject({ decision: 'pull_request', mode: 'code_review' })
    const again = await ask(taskId, PR)
    expect(again.json().id).toBe(response.json().id)
  })

  const refused: {
    name: string
    pr: number | null
    state: TaskState
    body: Record<string, unknown>
    status: number
    field?: string
    reason?: string
  }[] = [
    {
      name: 'a card without a pull request',
      pr: null,
      state: 'review',
      body: PR,
      status: 409,
      reason: 'not_offered',
    },
    { name: 'a card in Done', pr: 7, state: 'done', body: PR, status: 409, reason: 'not_offered' },
    {
      name: 'another mode',
      pr: 7,
      state: 'review',
      body: { ...PR, mode: 'check' },
      status: 400,
      field: 'mode',
    },
    {
      name: 'a proposal_id',
      pr: 7,
      state: 'review',
      body: { ...PR, proposal_id: crypto.randomUUID() },
      status: 400,
      field: 'proposal_id',
    },
  ]
  it.each(refused)('refuses $name (AC7)', async ({ pr, state, body, status, field, reason }) => {
    const { taskId } = await inReview({ pr })
    await db().updateTable('tasks').set({ state }).where('id', '=', taskId).execute()
    const response = await ask(taskId, body)
    expect(response.statusCode).toBe(status)
    if (field !== undefined) expect(JSON.stringify(response.json())).toContain(field)
    if (reason !== undefined) expect(response.json().details.reason).toBe(reason)
    expect(await helpRuns(taskId)).toHaveLength(0)
  })

  const branches: { name: string; branch: string | null; expected: string }[] = [
    { name: 'the run’s branch', branch: 'feat/x', expected: 'feat/x' },
    { name: 'the board’s name when the run has none', branch: null, expected: 'board/PAY-1-r1' },
  ]
  it.each(branches)('checks out $name as a pull_request source (AC2)', async (row) => {
    const { taskId } = await inReview({ branch: row.branch })
    await ask(taskId, PR)
    const help = await claim()
    expect(help?.decision_work.checkout).toEqual({
      source: 'pull_request',
      branch: row.expected,
      test_output: null,
    })
  })

  const TAIL_LINE = "[the board kept only the last 4,096 characters of this run's test output]"
  const BIG = 'z'.repeat(70_000)
  interface TestOutputRow {
    name: string
    events: { ts: string; payload: Record<string, unknown> }[]
    expected: string | null
  }
  const TEST_OUTPUTS: TestOutputRow[] = [
    {
      name: 'the newest event, whole',
      events: [
        { ts: '2026-11-01T10:00:00Z', payload: { output: 'old' } },
        { ts: '2026-11-01T11:00:00Z', payload: { output: BIG, output_tail: 'tail' } },
      ],
      expected: BIG,
    },
    {
      name: 'no output: the line, then output_tail',
      events: [{ ts: '2026-11-01T10:00:00Z', payload: { output_tail: 'tail' } }],
      expected: `${TAIL_LINE}\ntail`,
    },
    {
      name: 'neither field: the line and an empty tail',
      events: [{ ts: '2026-11-01T10:00:00Z', payload: {} }],
      expected: `${TAIL_LINE}\n`,
    },
    { name: 'no test_command event: null', events: [], expected: null },
  ]
  it.each(TEST_OUTPUTS)('carries test_output: $name (AC5)', async (row) => {
    const { taskId, runId } = await inReview()
    for (const event of row.events)
      await db()
        .insertInto('events')
        .values({
          id: crypto.randomUUID(),
          run_id: runId,
          phase_id: null,
          ts: new Date(event.ts),
          type: 'tool_call',
          agent: 'runner',
          model: null,
          tool: 'test_command',
          target: 'npm test',
          status: 'ok',
          duration_ms: 1,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          payload: JSON.stringify(event.payload),
        } as never)
        .execute()
    await ask(taskId, PR)
    const help = await claim()
    expect(help?.decision_work.checkout).toEqual({
      source: 'pull_request',
      branch: 'board/PAY-1-r1',
      test_output: row.expected,
    })
  })

  it('still lists a succeeded review after a push outside the board (AC24)', async () => {
    const { taskId } = await inReview()
    const created = (await ask(taskId, PR)).json()
    await db()
      .updateTable('helps')
      .set({ status: 'succeeded' })
      .where('id', '=', created.id)
      .execute()
    const listed = (await app.inject({ url: `/api/tasks/${taskId}/helps` })).json()
    expect(listed.map((help: { id: string }) => help.id)).toEqual([created.id])
  })

  it('reports has_pull_request on the task (AC1)', async () => {
    const withPr = await inReview()
    expect((await app.inject({ url: `/api/tasks/${withPr.taskId}` })).json().has_pull_request).toBe(
      true,
    )
  })
})

describe('the pull request review for a Re-run (AC20)', () => {
  const result = (marker: string, shape: 'new' | 'old') =>
    JSON.stringify(
      shape === 'new'
        ? {
            mode: 'code_review',
            verdict: 'changes',
            blockers: 1,
            findings: [
              {
                kind: 'bug',
                where: 'a.ts:1',
                text: marker,
                matters: 'm',
                destination: 'blocker',
                evidence: 'a.ts:1',
              },
            ],
            next_step: 'rerun_again',
            reasoning: 'r',
            unsure: 'u',
            commit: null,
            skipped: [],
          }
        : {
            mode: 'code_review',
            verdict: 'changes',
            findings: [{ kind: 'bug', where: 'a.ts:1', text: marker, matters: 'm' }],
            unsure: 'u',
            commit: null,
            skipped: [],
          },
    )
  async function failedWith(
    helps: {
      marker: string
      shape: 'new' | 'old'
      at: string
      retired: boolean
      run?: 'latest' | 'other'
    }[],
  ) {
    const { taskId, runId } = await seedQueuedRun(db(), { state: 'failed' })
    await db()
      .updateTable('runs')
      .set({ status: 'failed', queued_at: null, pr_number: 7 })
      .where('id', '=', runId)
      .execute()
    for (const help of helps) {
      const helpRun = await db()
        .insertInto('runs')
        .values({
          task_id: taskId,
          kind: 'help',
          number: 1 + Math.floor(Math.random() * 1e6),
          status: 'succeeded',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await db()
        .insertInto('helps')
        .values({
          run_id: helpRun.id,
          decision: 'pull_request',
          mode: 'code_review',
          status: 'succeeded',
          subject: JSON.stringify({
            pr_run_id: help.run === 'other' ? crypto.randomUUID() : runId,
          }),
          result: result(help.marker, help.shape),
          created_at: new Date(help.at),
          retired_at: help.retired ? new Date() : null,
        })
        .execute()
    }
    return taskId
  }
  const markers = async (taskId: string) =>
    (
      (await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/helps` })).json() as {
        mode: string
        result: { findings: { text: string }[] }
      }[]
    )
      .filter((h) => h.mode === 'code_review')
      .map((h) => h.result.findings[0]!.text)

  it('lists a retired, new-shape review of the latest delivery run', async () => {
    const taskId = await failedWith([
      { marker: 'old one', shape: 'new', at: '2026-11-01T10:00:00Z', retired: true },
    ])
    expect(await markers(taskId)).toEqual(['old one'])
  })

  it('lists the newest of two', async () => {
    const taskId = await failedWith([
      { marker: 'older', shape: 'new', at: '2026-11-01T10:00:00Z', retired: true },
      { marker: 'newer', shape: 'new', at: '2026-11-02T10:00:00Z', retired: true },
    ])
    expect(await markers(taskId)).toEqual(['newer'])
  })

  it.each([
    ['an old-shape review', { shape: 'old' as const, run: 'latest' as const }],
    ['a review of another run', { shape: 'new' as const, run: 'other' as const }],
  ])('lists nothing for %s', async (_name, extra) => {
    const taskId = await failedWith([
      { marker: 'x', at: '2026-11-01T10:00:00Z', retired: true, ...extra },
    ])
    expect(await markers(taskId)).toEqual([])
  })
})

/** What `get_decision` returns to the help. */
async function decision(taskId: string, helpId: string) {
  const { run_id } = await db()
    .updateTable('helps')
    .set({ status: 'running', runner_id: 'r1' })
    .where('id', '=', helpId)
    .returning('run_id')
    .executeTakeFirstOrThrow()
  const server = new McpServer({ name: 'board', version: '1.0.0' })
  registerBoardTools(server, { db: db(), runId: run_id, taskId, helpId, clock: () => new Date() })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(b)
  const out = (await client.callTool({ name: 'get_decision', arguments: {} })) as {
    content: { text: string }[]
  }
  return JSON.parse(out.content[0]!.text) as { start_project?: boolean }
}

describe('get_decision on a spec review (AC13)', () => {
  it.each([
    { name: 'a review of a Start task’s spec', start: true, mode: 'review', expected: true },
    { name: 'a review of another spec', start: false, mode: 'review', expected: undefined },
    { name: 'a restate of a Start task’s spec', start: true, mode: 'restate', expected: undefined },
  ])('carries start_project $expected for $name', async ({ start, mode, expected }) => {
    const taskId = await card('spec_review')
    await db().updateTable('tasks').set({ start }).where('id', '=', taskId).execute()
    const help = await ask(taskId, { decision: 'spec_review', mode })
    expect(help.statusCode, help.body).toBe(201)
    expect((await decision(taskId, help.json().id as string)).start_project).toBe(expected)
  })
})
