import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  closeTestDb,
  getTestDb,
  resetDb,
  TEST_MACHINE_ID,
  TEST_RUNNER_KEY,
} from './helpers.js'
import {
  GOOD_SPEC,
  seedProject,
  seedQueuedRun,
  seedRunningRun,
  seedTask,
  seedTitleRun,
} from './fixtures.js'
import { stoppedRunActions } from '../../src/modules/approvals/decision-rules.js'
import { openApproval } from '../../src/modules/approvals/approval.service.js'
import { publish, type BoardMessage } from '../../src/shared/bus.js'
import { RunnerService } from '../../src/modules/runner/runner.service.js'
import { TaskRepository } from '../../src/modules/tasks/task.repository.js'
import { Sweeper } from '../../src/modules/runs/sweeper.js'

let app: FastifyInstance
let now = new Date('2026-10-11T10:00:00Z')
const auth = { authorization: `Bearer ${TEST_RUNNER_KEY}` }

beforeAll(async () => {
  app = await buildTestApp({ clock: () => now })
})
beforeEach(async () => {
  await resetDb()
  now = new Date('2026-10-11T10:00:00Z')
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const claim = (wait_ms = 0) =>
  app.inject({
    method: 'POST',
    url: '/api/runner/claim',
    headers: auth,
    payload: { runner_id: 'r1', wait_ms },
  })

async function claimed() {
  const seeded = await seedQueuedRun(getTestDb())
  await claim()
  const token = (
    await app.inject({
      method: 'POST',
      url: `/api/runner/runs/${seeded.runId}/tokens`,
      headers: auth,
    })
  ).json().token as string
  return { ...seeded, token }
}

function event(
  runId: string,
  type: string,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    id: crypto.randomUUID(),
    run_id: runId,
    phase_id: null,
    ts: now.toISOString(),
    type,
    agent: null,
    model: null,
    tool: null,
    target: null,
    status: null,
    duration_ms: null,
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    payload,
    ...extra,
  }
}

const send = (token: string, events: unknown[]) =>
  app.inject({
    method: 'POST',
    url: '/api/runner/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { events },
  })

const state = async (taskId: string) =>
  (
    await getTestDb()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
  ).state

describe('the runner key', () => {
  it.each([
    ['no header', {}],
    ['the wrong key', { authorization: `Bearer ${'x'.repeat(40)}` }],
    ['another scheme', { authorization: `Basic ${TEST_RUNNER_KEY}` }],
  ])('answers %s with one identical 401', async (_name, headers) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers,
      payload: { runner_id: 'r1' },
    })
    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual({
      error: 'unauthorized',
      message: 'Missing or invalid credential',
    })
  })

  // The credential is checked before the body is read: a caller without one learns nothing of
  // the body's shape, whatever it sends.
  const RUN = '00000000-0000-4000-8000-000000000001'
  const routes = [
    '/api/runner/claim',
    '/api/runner/heartbeat',
    `/api/runner/runs/${RUN}/tokens`,
    '/api/runner/events',
    '/api/runner/tokens/retire',
  ]
  const credentials: [string, Record<string, string>][] = [
    ['no header', {}],
    ['a wrong secret', { authorization: `Bearer ${'x'.repeat(40)}` }],
  ]
  it.each(
    routes.flatMap((url) => credentials.map(([name, headers]) => [url, name, headers] as const)),
  )('answers %s with %s and an empty body with the same 401', async (url, _name, headers) => {
    const response = await app.inject({ method: 'POST', url, headers, payload: {} })
    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual({
      error: 'unauthorized',
      message: 'Missing or invalid credential',
    })
  })
})

describe('POST /api/runner/claim', () => {
  it('AC9: carries the project’s command timeout, 1800 s until it is changed', async () => {
    const { projectId, runId } = await seedQueuedRun(getTestDb())
    expect((await claim()).json().work.run.project.test_timeout_seconds).toBe(1800)
    await getTestDb()
      .updateTable('projects')
      .set({ test_timeout_seconds: 7200 })
      .where('id', '=', projectId)
      .execute()
    await getTestDb()
      .updateTable('runs')
      .set({ status: 'queued', pending: 'resume', queued_at: now, resume_message: 'go' })
      .where('id', '=', runId)
      .execute()
    expect((await claim()).json().work.run.project.test_timeout_seconds).toBe(7200)
  })

  it('answers no work when nothing is queued', async () => {
    expect((await claim()).json()).toEqual({ work: null })
  })

  const addCommand = async (projectId: string, name: string, command: string) =>
    (
      await getTestDb()
        .insertInto('project_test_commands')
        .values({ project_id: projectId, name, command })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  const choose = (taskId: string, id: string | null) =>
    getTestDb().updateTable('tasks').set({ test_command_id: id }).where('id', '=', taskId).execute()
  const stored = async (runId: string) =>
    (
      await getTestDb()
        .selectFrom('runs')
        .select('test_command')
        .where('id', '=', runId)
        .executeTakeFirstOrThrow()
    ).test_command

  it('fixes the chosen command at the first claim, and a resume keeps it', async () => {
    const { projectId, taskId, runId } = await seedQueuedRun(getTestDb())
    const unit = await addCommand(projectId, 'unit', 'npm run unit')
    await choose(taskId, unit)
    expect((await claim()).json().work.run.project.test_command).toBe('npm run unit')
    expect(await stored(runId)).toBe('npm run unit')

    await getTestDb()
      .updateTable('project_test_commands')
      .set({ command: 'npm run unit2' })
      .where('id', '=', unit)
      .execute()
    await choose(taskId, null)
    await getTestDb()
      .updateTable('runs')
      .set({ status: 'queued', pending: 'resume', queued_at: now, resume_message: 'go' })
      .where('id', '=', runId)
      .execute()
    const resume = (await claim()).json().work
    expect(resume.kind).toBe('resume')
    expect(resume.run.project.test_command).toBe('npm run unit')
  })

  it('carries the default when the task chose nothing, or its choice was removed', async () => {
    const { projectId, taskId } = await seedQueuedRun(getTestDb())
    expect((await claim()).json().work.run.project.test_command).toBe('npm test')

    // One run at a time in a project: the first has ended before the second can be claimed.
    await getTestDb().updateTable('runs').set({ status: 'succeeded' }).execute()
    const second = await seedQueuedRun(getTestDb(), { projectId, number: 2 })
    const unit = await addCommand(projectId, 'unit', 'npm run unit')
    await choose(second.taskId, unit)
    await getTestDb().deleteFrom('project_test_commands').where('id', '=', unit).execute()
    expect(taskId).not.toBe(second.taskId)
    expect((await claim()).json().work.run.project.test_command).toBe('npm test')
  })

  it('reads a spec run’s command at claim and stores nothing', async () => {
    const db = getTestDb()
    const project = await seedProject(db)
    const unit = await addCommand(project.id, 'unit', 'unit')
    const task = await seedTask(db, project.id, { state: 'spec_draft' })
    await choose(task.id, unit)
    const run = await db
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: 'spec',
        number: 1,
        spec_version: null,
        status: 'queued',
        queued_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const work = (await claim()).json().work
    expect(work.run.kind).toBe('spec')
    expect(work.run.project.test_command).toBe('unit')
    expect(await stored(run.id)).toBeNull()
  })

  it('gives a spec run its project’s lessons as they stand at claim, and no other run', async () => {
    const db = getTestDb()
    const project = await seedProject(db)
    const task = await seedTask(db, project.id, { state: 'spec_draft' })
    for (const text of ['Zebra first.', 'Apple second.'])
      await db.insertInto('project_lessons').values({ project_id: project.id, text }).execute()
    await db
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: 'spec',
        number: 1,
        spec_version: null,
        status: 'queued',
        queued_at: new Date(),
      })
      .execute()
    await db
      .updateTable('project_lessons')
      .set({ text: 'Zebra, edited.' })
      .where('text', '=', 'Zebra first.')
      .execute()
    const spec = (await claim()).json().work.run
    expect(spec.kind).toBe('spec')
    expect(spec.lessons).toEqual(['Zebra, edited.', 'Apple second.'])

    // The spec run is now running: it ends, so the project has room for another.
    await db.updateTable('runs').set({ status: 'succeeded' }).where('kind', '=', 'spec').execute()
    await seedQueuedRun(db, { projectId: project.id, number: 2 })
    const delivery = (await claim()).json().work.run
    expect(delivery.kind).toBe('delivery')
    expect(delivery).not.toHaveProperty('lessons')
  })

  it('hands over the oldest queued run with everything the runner needs, once', async () => {
    const { taskId, runId } = await seedQueuedRun(getTestDb())
    const work = (await claim()).json().work
    expect(work).toMatchObject({
      kind: 'start',
      run: {
        id: runId,
        number: 1,
        kind: 'delivery',
        spec_version: 1,
        task: { id: taskId, key: 'PAY-1', title: 'Retry webhooks', budget_usd: null },
        spec: { version: 1, criteria: [{ id: 'AC1' }] },
        project: {
          key: 'PAY',
          repo_path: '/repos/PAY',
          repo_kept: false,
          github_repo: 'owner/pay',
          base_branch: 'main',
          test_command: 'npm test',
        },
      },
    })
    expect(await state(taskId)).toBe('running')
    expect((await claim()).json()).toEqual({ work: null })
  })

  it('numbers the run among the task’s delivery runs, not its drafts', async () => {
    const { taskId } = await seedQueuedRun(getTestDb())
    await getTestDb()
      .insertInto('runs')
      .values({
        task_id: taskId,
        kind: 'spec',
        number: 1,
        spec_version: null,
        status: 'succeeded',
        created_at: new Date('2026-01-01T00:00:00Z'),
      })
      .execute()
    expect((await claim()).json().work.run.number).toBe(1)
  })

  it('carries the approval note of the spec, for a run and for a re-run of the version', async () => {
    const { taskId } = await seedQueuedRun(getTestDb())
    await getTestDb()
      .updateTable('specs')
      .set({ approval_note: 'avoid the fake clock' })
      .where('task_id', '=', taskId)
      .execute()
    expect((await claim()).json().work.run.spec.approval_note).toBe('avoid the fake clock')
    await getTestDb()
      .updateTable('runs')
      .set({ status: 'succeeded' })
      .where('task_id', '=', taskId)
      .execute()
    await getTestDb()
      .updateTable('tasks')
      .set({ state: 'ready' })
      .where('id', '=', taskId)
      .execute()
    await getTestDb()
      .insertInto('runs')
      .values({
        task_id: taskId,
        kind: 'delivery',
        number: 2,
        spec_version: 1,
        status: 'queued',
        queued_at: new Date(),
      })
      .execute()
    expect((await claim()).json().work.run.spec.approval_note).toBe('avoid the fake clock')
  })

  it('carries a null approval note for a spec without one', async () => {
    await seedQueuedRun(getTestDb())
    expect((await claim()).json().work.run.spec.approval_note).toBeNull()
  })

  it('waits for work when asked to, and answers as soon as a run is queued', async () => {
    const pending = claim(5_000)
    await new Promise((done) => setTimeout(done, 200))
    // Seeded directly, so the test publishes what Task 10's queueDeliveryRun publishes.
    const { runId } = await seedQueuedRun(getTestDb())
    await publish(getTestDb(), { topic: 'run.queued', runId })
    expect((await pending).json().work.run.id).toBe(runId)
  })

  it('cancels a queued run whose task was cancelled, instead of handing it over', async () => {
    const { runId } = await seedQueuedRun(getTestDb(), { state: 'failed' })
    expect((await claim()).json()).toEqual({ work: null })
    const run = await getTestDb()
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run.status).toBe('cancelled')
  })
})

describe('run tokens', () => {
  it('accept events for their own run', async () => {
    const { runId, token } = await claimed()
    expect((await send(token, [event(runId, 'message', {})])).json()).toEqual({ accepted: 1 })
  })

  it('refuse events for another run', async () => {
    const { token } = await claimed()
    const response = await send(token, [event(crypto.randomUUID(), 'message', {})])
    expect(response.statusCode).toBe(401)
  })

  it('expire twelve hours after issue', async () => {
    const { runId, token } = await claimed()
    now = new Date(now.getTime() + 12 * 3600_000 + 1)
    expect((await send(token, [event(runId, 'message', {})])).statusCode).toBe(401)
  })

  it('stop working five minutes after they are retired', async () => {
    const { runId, token } = await claimed()
    const retired = await app.inject({
      method: 'POST',
      url: '/api/runner/tokens/retire',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(retired.statusCode).toBe(204)
    now = new Date(now.getTime() + 4 * 60_000)
    expect((await send(token, [event(runId, 'message', {})])).statusCode).toBe(200)
    now = new Date(now.getTime() + 2 * 60_000)
    expect((await send(token, [event(runId, 'message', {})])).statusCode).toBe(401)
  })

  it('are issued only for a run that is running', async () => {
    const { runId } = await seedQueuedRun(getTestDb())
    const response = await app.inject({
      method: 'POST',
      url: `/api/runner/runs/${runId}/tokens`,
      headers: auth,
    })
    expect(response.statusCode).toBe(409)
  })
})

describe('POST /api/runner/events', () => {
  it('records a phase from its start and end events, with usage on the events', async () => {
    const { runId, token } = await claimed()
    const phaseId = crypto.randomUUID()
    await send(token, [
      event(
        runId,
        'phase_start',
        { name: 'plan', attempt: 1, session_id: crypto.randomUUID() },
        { phase_id: phaseId, agent: 'planner', model: 'm' },
      ),
      event(
        runId,
        'message',
        {},
        {
          phase_id: phaseId,
          agent: 'planner',
          model: 'm',
          usage: { input: 10, output: 20, cache_read: 30, cache_write: 40 },
        },
      ),
      event(
        runId,
        'phase_end',
        { status: 'succeeded', summary_md: 'Planned', reported_cost: { m: 0.01 } },
        { phase_id: phaseId },
      ),
    ])
    const phase = await getTestDb()
      .selectFrom('phases')
      .selectAll()
      .where('id', '=', phaseId)
      .executeTakeFirstOrThrow()
    expect(phase).toMatchObject({
      name: 'plan',
      attempt: 1,
      status: 'succeeded',
      summary_md: 'Planned',
      reported_cost: { m: 0.01 },
    })
    const run = await getTestDb()
      .selectFrom('runs')
      .select('current_phase')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run.current_phase).toBe('plan')
  })

  describe('cache_write_5m of an event', () => {
    const usage = (cache_write: number, five?: number) => ({
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write,
      ...(five === undefined ? {} : { cache_write_5m: five }),
    })
    const stored = async (id: string) =>
      (
        await getTestDb()
          .selectFrom('events')
          .select('cache_write_5m')
          .where('id', '=', id)
          .execute()
      ).map((row) => Number(row.cache_write_5m))
    it.each([
      ['stores it', usage(40, 15), 200, [15]],
      ['counts it as zero when the runner sends none', usage(40), 200, [0]],
      ['refuses one above cache_write', usage(10, 11), 400, []],
    ])('%s', async (_name, eventUsage, status, rows) => {
      const { runId, token } = await claimed()
      const e = event(runId, 'message', {}, { agent: 'planner', model: 'm', usage: eventUsage })
      const response = await send(token, [e])
      expect(response.statusCode).toBe(status)
      if (status === 400) expect(response.json().error).toBe('validation_error')
      expect(await stored(e.id)).toEqual(rows)
    })

    it('stores none of a batch that holds one refused event', async () => {
      const { runId, token } = await claimed()
      const good = event(runId, 'message', {}, { usage: usage(40, 15) })
      const bad = event(runId, 'message', {}, { usage: usage(10, 11) })
      expect((await send(token, [good, bad])).statusCode).toBe(400)
      expect(await stored(good.id)).toEqual([])
    })
  })

  describe('the worktree path of a phase_start', () => {
    const pathOf = async (runId: string) =>
      (
        await getTestDb()
          .selectFrom('runs')
          .select('worktree_path')
          .where('id', '=', runId)
          .executeTakeFirstOrThrow()
      ).worktree_path
    const start = (
      runId: string,
      payload: Record<string, unknown>,
      phaseId = crypto.randomUUID(),
    ) =>
      event(
        runId,
        'phase_start',
        { name: 'spec', attempt: 1, session_id: crypto.randomUUID(), ...payload },
        { phase_id: phaseId, agent: 'spec-writer', model: 'm' },
      )

    it('is recorded while the run runs, kept by a start without one, and replaced by a run_end', async () => {
      const { runId, token } = await claimed()
      await send(token, [start(runId, { worktree_path: '/wt/spec' })])
      expect(await pathOf(runId)).toBe('/wt/spec')
      await send(token, [start(runId, {})])
      expect(await pathOf(runId)).toBe('/wt/spec')
      await send(token, [
        event(runId, 'run_end', { outcome: 'failed', reason: 'x', worktree_path: '/wt/other' }),
      ])
      expect(await pathOf(runId)).toBe('/wt/other')
    })

    it('is recorded by a resumed start too', async () => {
      const { runId, token } = await claimed()
      const phaseId = crypto.randomUUID()
      await send(token, [start(runId, {}, phaseId)])
      expect(await pathOf(runId)).toBeNull()
      await send(token, [start(runId, { resumed: true, worktree_path: '/wt/spec' }, phaseId)])
      expect(await pathOf(runId)).toBe('/wt/spec')
    })

    it('is not recorded once the run no longer runs', async () => {
      const { runId, token } = await claimed()
      await getTestDb()
        .updateTable('runs')
        .set({ status: 'blocked' })
        .where('id', '=', runId)
        .execute()
      await send(token, [start(runId, { worktree_path: '/wt/spec' })])
      expect(await pathOf(runId)).toBeNull()
    })
  })

  it('stores the largest test_command event whole (AC4)', async () => {
    const { runId, token } = await claimed()
    const lines: string[] = []
    let bytes = 0
    for (let i = 0; bytes < 1_048_576; i++) {
      const line = `\u001b[32m✓\u001b[39m tests/unit/file-${i}.test.ts \u001b[2m(${i} tests)\u001b[22m\n`
      const room = 1_048_576 - bytes
      const piece = line.length > room ? 'x'.repeat(room - 1) + '\n' : line
      lines.push(piece)
      bytes += piece.length
    }
    const output = `exit code: 1\n[output cut to its end]\n${lines.join('')}`
    const outputTail = output.slice(-4_096)
    const id = crypto.randomUUID()
    const response = await send(token, [
      event(
        runId,
        'tool_call',
        {
          exit_code: 1,
          timed_out: false,
          truncated: true,
          passed_at: null,
          output_tail: outputTail,
          output,
        },
        { id, agent: 'runner', tool: 'test_command', target: 'npm test', status: 'error' },
      ),
    ])
    expect(response.statusCode).toBeLessThan(300)
    const stored = await getTestDb()
      .selectFrom('events')
      .select('payload')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const payload = stored.payload as { output: string; output_tail: string }
    expect(payload.output === output).toBe(true)
    expect(payload.output_tail === outputTail).toBe(true)
  })

  // Ajv's default type coercion turned a null in a `string | null` field into "" and a null
  // duration into 0; found by the first smoke run, 2026-10-18.
  it('stores the fields an event leaves null as null', async () => {
    const { runId, token } = await claimed()
    const sent = event(runId, 'tool_call', {}, { agent: 'runner', tool: 'test_command' })
    expect((await send(token, [sent])).json()).toEqual({ accepted: 1 })
    const row = await getTestDb()
      .selectFrom('events')
      .select(['model', 'target', 'status', 'duration_ms', 'phase_id'])
      .where('id', '=', sent.id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({
      model: null,
      target: null,
      status: null,
      duration_ms: null,
      phase_id: null,
    })
  })

  // Review Focus 3: a replay after the server was down counts each event once.
  it('ignores a replayed event', async () => {
    const { runId, token } = await claimed()
    const same = event(
      runId,
      'message',
      {},
      { model: 'm', usage: { input: 5, output: 0, cache_read: 0, cache_write: 0 } },
    )
    expect((await send(token, [same])).json()).toEqual({ accepted: 1 })
    expect((await send(token, [same])).json()).toEqual({ accepted: 0 })
    const rows = await getTestDb()
      .selectFrom('events')
      .select('input')
      .where('run_id', '=', runId)
      .execute()
    expect(rows).toEqual([{ input: 5 }])
  })

  it('moves the card to Review and records the pull request', async () => {
    const { runId, taskId, token } = await claimed()
    const announced = app.bus.next('run.event', 5_000)
    await send(token, [
      event(runId, 'run_end', {
        outcome: 'review',
        pr_number: 7,
        pr_url: 'https://github.com/owner/pay/pull/7',
        branch: 'board/PAY-1-r1',
      }),
    ])
    expect(await state(taskId)).toBe('review')
    const run = await getTestDb()
      .selectFrom('runs')
      .selectAll()
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run).toMatchObject({ status: 'succeeded', pr_number: 7, branch: 'board/PAY-1-r1' })
    const artifact = await getTestDb()
      .selectFrom('artifacts')
      .selectAll()
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(artifact).toMatchObject({ kind: 'pr', uri: 'https://github.com/owner/pay/pull/7' })
    expect(await announced).toEqual({ topic: 'run.event', runId, taskId })
  })

  // A runner without the GitHub CLI pushes its branch and opens no pull request (AIDP-298).
  it('moves the card to Review with its branch alone when no pull request was opened', async () => {
    const { runId, taskId, token } = await claimed()
    await send(token, [event(runId, 'run_end', { outcome: 'review', branch: 'board/PAY-1-r1' })])
    expect(await state(taskId)).toBe('review')
    const run = await getTestDb()
      .selectFrom('runs')
      .selectAll()
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run).toMatchObject({
      status: 'succeeded',
      pr_number: null,
      pr_url: null,
      branch: 'board/PAY-1-r1',
    })
    const artifacts = await getTestDb()
      .selectFrom('artifacts')
      .select('kind')
      .where('run_id', '=', runId)
      .execute()
    expect(artifacts).toEqual([])
    const task = (await app.inject({ method: 'GET', url: `/api/tasks/${taskId}` })).json()
    expect(task).toMatchObject({ state: 'review', has_pull_request: false })
  })

  it('moves the card to Failed with the reason', async () => {
    const { runId, taskId, token } = await claimed()
    await send(token, [
      event(runId, 'run_end', { outcome: 'failed', reason: 'verify failed three times' }),
    ])
    expect(await state(taskId)).toBe('failed')
    const run = await getTestDb()
      .selectFrom('runs')
      .select(['status', 'failure_reason'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run).toEqual({ status: 'failed', failure_reason: 'verify failed three times' })
  })

  it('accepts a failure report for a card the owner already cancelled', async () => {
    const { runId, taskId, token } = await claimed()
    await getTestDb()
      .updateTable('tasks')
      .set({ state: 'failed' })
      .where('id', '=', taskId)
      .execute()
    const response = await send(token, [
      event(runId, 'run_end', { outcome: 'cancelled', reason: 'cancelled by the owner' }),
    ])
    expect(response.statusCode).toBe(200)
    expect(await state(taskId)).toBe('failed')
  })

  it('refuses a malformed phase event without storing any of the batch', async () => {
    const { runId, token } = await claimed()
    const response = await send(token, [
      event(runId, 'message', {}),
      event(
        runId,
        'phase_start',
        { name: 'deploy', attempt: 1 },
        { phase_id: crypto.randomUUID(), agent: 'a', model: 'm' },
      ),
    ])
    expect(response.statusCode).toBe(400)
    const rows = await getTestDb()
      .selectFrom('events')
      .select('id')
      .where('run_id', '=', runId)
      .execute()
    expect(rows).toEqual([])
  })
})

describe('POST /api/runner/heartbeat', () => {
  it('records liveness and hands back the runs the owner cancelled', async () => {
    const { runId } = await claimed()
    await getTestDb()
      .updateTable('runs')
      .set({ cancel_requested: true })
      .where('id', '=', runId)
      .execute()
    const response = await app.inject({
      method: 'POST',
      url: '/api/runner/heartbeat',
      headers: auth,
      payload: { runner_id: 'r1', run_ids: [runId] },
    })
    expect(response.json()).toEqual({ cancel: [runId], pause: [] })
    const run = await getTestDb()
      .selectFrom('runs')
      .select('last_heartbeat_at')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run.last_heartbeat_at).toEqual(now)
  })
})

const db = () => getTestDb()
const at = (seconds: number) => new Date(now.getTime() + seconds * 1_000)
const CHECKPOINT = (phaseId: string, sessionId: string) => ({
  stage: 'build',
  attempt: 1,
  phase_id: phaseId,
  session: { id: sessionId, baseline: {}, reported: {} },
  head: 'abc123',
  plan_artifact_id: null,
  failing_report_id: null,
})

/** A run paused and answered: queued to resume, as the approvals service leaves it. */
async function queuedResume(projectKey = 'PAY', queuedAt = at(1)) {
  const run = await seedRunningRun(db(), { projectKey })
  await db()
    .updateTable('runs')
    .set({
      status: 'queued',
      pending: 'resume',
      queued_at: queuedAt,
      resume_message: 'The owner answered your question:\n\nBlue',
      checkpoint: JSON.stringify(CHECKPOINT(run.phaseId, run.sessionId)),
    })
    .where('id', '=', run.runId)
    .execute()
  await db().updateTable('phases').set({ status: 'paused' }).where('id', '=', run.phaseId).execute()
  return run
}

/** A run cancelled while paused, its worktree still on disk. */
async function queuedCleanup(projectKey = 'PAY', queuedAt = at(1)) {
  const run = await seedRunningRun(db(), { projectKey })
  await db()
    .updateTable('runs')
    .set({ status: 'cancelled', pending: 'cleanup', queued_at: queuedAt, worktree_path: '/wt/x' })
    .where('id', '=', run.runId)
    .execute()
  return run
}

const runRow = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

describe('a run whose branch name was taken on origin', () => {
  it('saves the remote name at once, and hands it back on the claim of a resume', async () => {
    const { runId, token } = await claimed()
    expect((await runRow(runId)).branch).toBeNull()
    const sent = await send(token, [
      event(
        runId,
        'tool_call',
        { remote: 'board/PAY-1-r1-2', default: 'board/PAY-1-r1', reason: 'taken on origin' },
        { tool: 'branch_named', status: 'ok' },
      ),
    ])
    expect(sent.statusCode).toBe(200)
    expect(await runRow(runId)).toMatchObject({ status: 'running', branch: 'board/PAY-1-r1-2' })

    await db()
      .updateTable('runs')
      .set({ status: 'queued', pending: 'resume', queued_at: at(1) })
      .where('id', '=', runId)
      .execute()
    expect((await claim()).json().work.run.remote_branch).toBe('board/PAY-1-r1-2')
  })

  it('hands null on the claim of a resume that never renamed', async () => {
    await queuedResume()
    expect((await claim()).json().work.run.remote_branch).toBeNull()
  })
})

describe('claiming resumes and cleanups', () => {
  it('hands over a resume with its checkpoint, message and allowed files; the card stays Running', async () => {
    const { runId, taskId, phaseId, sessionId } = await queuedResume()
    await db()
      .insertInto('artifacts')
      .values({
        run_id: runId,
        phase_id: null,
        kind: 'plan',
        body_md: 'plan',
        uri: null,
        data: JSON.stringify({
          steps: [{ files: ['src/a.ts'] }, { files: ['src/a.ts', 'src/c.ts'] }],
        }),
      })
      .execute()
    await db()
      .insertInto('approval_requests')
      .values({
        run_id: runId,
        phase_id: phaseId,
        kind: 'out_of_plan',
        question: 'May I?',
        options: '[]',
        recommendation: null,
        context_md: null,
        status: 'answered',
        answer: JSON.stringify({ option_id: 'allow' }),
        checkpoint: null,
        files: JSON.stringify(['src/b.ts']),
        answered_at: now,
      })
      .execute()

    const work = (await claim()).json().work
    expect(work).toMatchObject({
      kind: 'resume',
      run: { id: runId, task: { key: 'PAY-1' }, project: { key: 'PAY' } },
      checkpoint: CHECKPOINT(phaseId, sessionId),
      message: 'The owner answered your question:\n\nBlue',
      allowed_files: ['src/a.ts', 'src/c.ts', 'src/b.ts'],
    })
    expect(await state(taskId)).toBe('running')
    expect(await runRow(runId)).toMatchObject({
      status: 'running',
      pending: null,
      queued_at: null,
      runner_id: 'r1',
      last_heartbeat_at: now,
    })
    expect((await claim()).json()).toEqual({ work: null })
  })

  it('hands over only the plan’s files when an out-of-plan request was answered in words alone', async () => {
    const { runId, phaseId } = await queuedResume()
    await db()
      .insertInto('artifacts')
      .values({
        run_id: runId,
        phase_id: null,
        kind: 'plan',
        body_md: 'plan',
        uri: null,
        data: JSON.stringify({ steps: [{ files: ['src/a.ts'] }] }),
      })
      .execute()
    await db()
      .insertInto('approval_requests')
      .values({
        run_id: runId,
        phase_id: phaseId,
        kind: 'out_of_plan',
        question: 'May I?',
        options: '[]',
        recommendation: null,
        context_md: null,
        status: 'answered',
        answer: JSON.stringify({ text: 'Allow it.' }),
        checkpoint: null,
        files: JSON.stringify(['src/b.ts']),
        answered_at: now,
      })
      .execute()
    const work = (await claim()).json().work
    expect(work.allowed_files).toEqual(['src/a.ts'])
  })

  it('hands over files the owner allowed while the run was blocked at tests, and a continuing run inherits them', async () => {
    const run = await seedRunningRun(db(), { projectKey: 'PAY' })
    await db()
      .updateTable('runs')
      .set({
        status: 'blocked',
        block: JSON.stringify({ cause: 'step_failed', stage: 'tests' }),
        checkpoint: JSON.stringify({ ...CHECKPOINT(run.phaseId, run.sessionId), stage: 'tests' }),
      })
      .where('id', '=', run.runId)
      .execute()
    await db().updateTable('tasks').set({ state: 'blocked' }).where('id', '=', run.taskId).execute()
    const file = 'tests/ui/global-setup.ts'
    const allowed = await act(run.taskId, 'allow-files', { files: [file] })
    expect(allowed.statusCode).toBe(200)
    expect((await act(run.taskId, 'resume')).statusCode).toBe(200)
    const work = (await claim()).json().work
    expect(work).toMatchObject({ kind: 'resume', allowed_files: [file] })

    await db()
      .updateTable('runs')
      .set({ status: 'succeeded', queued_at: null })
      .where('id', '=', run.runId)
      .execute()
    await db().updateTable('tasks').set({ state: 'ready' }).where('id', '=', run.taskId).execute()
    await db()
      .insertInto('runs')
      .values({
        task_id: run.taskId,
        kind: 'delivery',
        number: 2,
        spec_version: 1,
        status: 'queued',
        queued_at: at(2),
        continues_run: 1,
        branch: 'board/PAY-1',
        pr_number: 7,
      })
      .execute()
    expect((await claim()).json().work).toMatchObject({
      kind: 'start',
      allowed_files: [file],
    })
  })

  it('hands over the approved migrations, also as allowed files; a refused one is in neither', async () => {
    const { runId, phaseId } = await queuedResume()
    const ask = (path: string, option_id: string, context_md = 'code', answered_at = now) =>
      db()
        .insertInto('approval_requests')
        .values({
          run_id: runId,
          phase_id: phaseId,
          kind: 'migration',
          question: 'Adds a column.',
          options: '[]',
          recommendation: null,
          context_md,
          status: 'answered',
          answer: JSON.stringify({ option_id }),
          checkpoint: null,
          files: JSON.stringify([path]),
          answered_at,
        })
        .execute()
    await ask('server/src/db/migrations/004_x.ts', 'allow')
    await ask('server/src/db/migrations/005_y.ts', 'refuse')
    const work = (await claim()).json().work
    expect(work.approved_migrations).toEqual([
      { path: 'server/src/db/migrations/004_x.ts', content: 'code' },
    ])
    expect(work.allowed_files).toEqual(['server/src/db/migrations/004_x.ts'])
  })

  it('hands over each migration once, with the content of the newest allowed request', async () => {
    const { runId, phaseId } = await queuedResume()
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
    const path = 'server/src/db/migrations/004_x.ts'
    const ask = (context_md: string, option_id: string, minutes: number) =>
      db()
        .insertInto('approval_requests')
        .values({
          run_id: runId,
          phase_id: phaseId,
          kind: 'migration',
          question: 'Adds a column.',
          options: '[]',
          recommendation: null,
          context_md,
          status: 'answered',
          answer: JSON.stringify({ option_id }),
          checkpoint: null,
          files: JSON.stringify([path]),
          answered_at: at(minutes),
        })
        .execute()
    await ask('first', 'allow', 1)
    await ask('second', 'allow', 2)
    await ask('third', 'refuse', 3)
    const work = (await claim()).json().work
    expect(work.approved_migrations).toEqual([{ path, content: 'second' }])
  })

  it('derives a checkpoint from the records when the runner never sent one', async () => {
    const { runId, phaseId, sessionId } = await queuedResume()
    await db().updateTable('runs').set({ checkpoint: null }).where('id', '=', runId).execute()
    expect((await claim()).json().work.checkpoint).toEqual({
      stage: 'build',
      attempt: 1,
      phase_id: phaseId,
      session: { id: sessionId, baseline: {}, reported: {} },
      head: null,
      plan_artifact_id: null,
      failing_report_id: null,
    })
  })

  it('hands over a cleanup with what the runner needs to remove the worktree', async () => {
    const { runId } = await queuedCleanup()
    expect((await claim()).json().work).toEqual({
      kind: 'cleanup',
      run: {
        id: runId,
        repo_path: '/repos/PAY',
        worktree_path: '/wt/x',
        isolated: false,
        project_key: 'PAY',
      },
    })
    expect(await runRow(runId)).toMatchObject({
      status: 'cancelled',
      pending: null,
      queued_at: null,
    })
  })

  it('hands over work oldest first, whatever its kind', async () => {
    const start = await seedQueuedRun(db(), { projectKey: 'ONE' })
    await db()
      .updateTable('runs')
      .set({ queued_at: at(2) })
      .where('id', '=', start.runId)
      .execute()
    await queuedResume('TWO', at(1))
    await queuedCleanup('THREE', at(3))
    const kinds = []
    for (let n = 0; n < 3; n++) kinds.push((await claim()).json().work.kind)
    expect(kinds).toEqual(['resume', 'start', 'cleanup'])
  })

  it('wakes a waiting claim as soon as the owner answers', async () => {
    const run = await seedRunningRun(db())
    const { id } = await db()
      .transaction()
      .execute((trx) =>
        openApproval(
          trx,
          {
            runId: run.runId,
            taskId: run.taskId,
            phaseId: run.phaseId,
            kind: 'question',
            question: 'Which colour?',
            options: [{ id: 'a', label: 'Red' }],
          },
          now,
          { recordEvent: true },
        ),
      )
    // The question's own message must have arrived before the claim subscribes.
    await new Promise((done) => setTimeout(done, 200))
    const started = Date.now()
    const waiting = claim(5_000)
    await new Promise((done) => setTimeout(done, 200))
    await app.inject({
      method: 'POST',
      url: `/api/approvals/${id}/answer`,
      payload: { option_id: 'a' },
    })
    expect((await waiting).json().work).toMatchObject({ kind: 'resume', run: { id: run.runId } })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('takes a skipped start off the queue', async () => {
    const { runId } = await seedQueuedRun(db(), { state: 'failed' })
    await claim()
    expect(await runRow(runId)).toMatchObject({ status: 'cancelled', queued_at: null })
  })
})

describe('the heartbeat’s answer', () => {
  const beat = (runIds: string[], runner = 'r1') =>
    app.inject({
      method: 'POST',
      url: '/api/runner/heartbeat',
      headers: auth,
      payload: { runner_id: runner, run_ids: runIds },
    })

  it.each([
    {
      name: 'a paused run of this runner is to pause',
      status: 'paused',
      owner: 'r1',
      cancel: false,
      pause: true,
    },
    {
      name: 'a running run of this runner goes on',
      status: 'running',
      owner: 'r1',
      cancel: false,
      pause: false,
    },
    {
      name: 'a blocked run is to stop',
      status: 'blocked',
      owner: 'r1',
      cancel: true,
      pause: false,
    },
    {
      name: 'a cancelled run is to stop',
      status: 'cancelled',
      owner: 'r1',
      cancel: true,
      pause: false,
    },
    {
      name: 'another runner’s run is to stop',
      status: 'running',
      owner: 'r2',
      cancel: true,
      pause: false,
    },
  ] as const)('$name', async ({ status, owner, cancel, pause }) => {
    const { runId } = await seedRunningRun(db())
    await db()
      .updateTable('runs')
      .set({ status, runner_id: owner })
      .where('id', '=', runId)
      .execute()
    expect((await beat([runId])).json()).toEqual({
      cancel: cancel ? [runId] : [],
      pause: pause ? [runId] : [],
    })
  })
})

const claimHelp = () =>
  app.inject({
    method: 'POST',
    url: '/api/runner/helps/claim',
    headers: auth,
    payload: { runner_id: 'r1', wait_ms: 0 },
  })

describe('events that pause, block and resume', () => {
  const S1 = '00000000-0000-4000-8000-0000000000c1'
  const S2 = '00000000-0000-4000-8000-0000000000c2'
  async function running() {
    const seeded = await claimed()
    const phaseId = crypto.randomUUID()
    const started = await send(seeded.token, [
      event(
        seeded.runId,
        'phase_start',
        { name: 'build', attempt: 1, session_id: S1 },
        { phase_id: phaseId, agent: 'builder', model: 'sonnet' },
      ),
    ])
    expect(started.json()).toEqual({ accepted: 1 })
    return { ...seeded, phaseId }
  }
  const phase = (id: string) =>
    db().selectFrom('phases').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

  it('keeps the latest checkpoint on the run', async () => {
    const { runId, token, phaseId } = await running()
    const checkpoint = CHECKPOINT(phaseId, S1)
    expect((await send(token, [event(runId, 'checkpoint', checkpoint)])).statusCode).toBe(200)
    expect((await runRow(runId)).checkpoint).toEqual(checkpoint)
  })

  it('blocks the run and the card on a failed step, pausing the phase', async () => {
    const { runId, taskId, token, phaseId } = await running()
    const block = { cause: 'step_failed', stage: 'push', command: 'git push', output: 'rejected' }
    await send(token, [event(runId, 'error', { blocks: true, ...block })])
    expect(await runRow(runId)).toMatchObject({ status: 'blocked', block })
    expect(await state(taskId)).toBe('blocked')
    expect((await phase(phaseId)).status).toBe('paused')
  })

  it('AC6: blocks the run and the card on a refusal, and the card offers Resume and Cancel run', async () => {
    const { runId, taskId, token } = await running()
    const block = {
      cause: 'refused',
      stage: 'build',
      refusal: 'usage_limit',
      message: "You've hit your session limit",
      api_status: 429,
      window: 'five_hour',
      resets_at: '2026-10-31T01:30:00.000Z',
    }
    expect(
      (await send(token, [event(runId, 'error', { blocks: true, ...block })])).statusCode,
    ).toBe(200)
    expect(await runRow(runId)).toMatchObject({ status: 'blocked', block })
    expect(await state(taskId)).toBe('blocked')
    expect(
      stoppedRunActions({
        taskState: 'blocked',
        blockCause: 'refused',
        blockStage: 'tests',
        planToKeep: false,
        checkpoint: true,
        approvalCurrent: false,
        openProposals: [],
        hasPullRequest: false,
      }),
    ).toEqual(['resume', 'cancel'])
  })

  const CANNOT_RUN = {
    blocks: true,
    cause: 'cannot_run',
    stage: 'tests',
    missing: 'prerequisite',
    command: 'npm test',
    message: 'Docker is not installed.',
    output: 'the test command could not run',
  }

  it('AC11: shows a cannot_run block on the card', async () => {
    const { runId, taskId, token } = await running()
    expect((await send(token, [event(runId, 'error', CANNOT_RUN)])).statusCode).toBe(200)
    const { blocks, ...block } = CANNOT_RUN
    expect(blocks).toBe(true)
    expect(await runRow(runId)).toMatchObject({ status: 'blocked', block })
    const card = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}` })
    expect(card.json().block).toEqual(block)
  })

  it.each([
    ['no message', { message: undefined }],
    ['no missing', { missing: undefined }],
    ['a missing of another kind', { missing: 'other' }],
  ])('AC11: refuses a cannot_run block with %s', async (_name, change) => {
    const { runId, token } = await running()
    const response = await send(token, [event(runId, 'error', { ...CANNOT_RUN, ...change })])
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
    expect((await runRow(runId)).block).toBeNull()
  })

  it('refuses a refusal with an unknown kind, storing no block', async () => {
    const { runId, token } = await running()
    const response = await send(token, [
      event(runId, 'error', {
        blocks: true,
        cause: 'refused',
        stage: 'build',
        refusal: 'overload',
        message: 'm',
      }),
    ])
    expect(response.statusCode).toBe(400)
    expect((await runRow(runId)).block).toBeNull()
  })

  it('records a block on a card the owner already moved, moving nothing', async () => {
    const { runId, taskId, token } = await running()
    await db().updateTable('tasks').set({ state: 'failed' }).where('id', '=', taskId).execute()
    await send(token, [
      event(runId, 'error', { blocks: true, cause: 'runner_stopped', stage: 'build' }),
    ])
    expect(await state(taskId)).toBe('failed')
    expect((await runRow(runId)).block).toEqual({ cause: 'runner_stopped', stage: 'build' })
  })

  it('runs a paused phase again on a resumed start, with its new session', async () => {
    const { runId, token, phaseId } = await running()
    await db().updateTable('phases').set({ status: 'paused' }).where('id', '=', phaseId).execute()
    await send(token, [
      event(
        runId,
        'phase_start',
        { name: 'build', attempt: 1, session_id: S2, resumed: true },
        { phase_id: phaseId, agent: 'builder', model: 'sonnet' },
      ),
    ])
    expect(await phase(phaseId)).toMatchObject({ status: 'running', session_id: S2 })
  })

  it('marks a phase interrupted when its end says so', async () => {
    const { runId, token, phaseId } = await running()
    await send(token, [
      event(runId, 'phase_end', { status: 'succeeded', interrupted: true }, { phase_id: phaseId }),
    ])
    expect((await phase(phaseId)).interrupted).toBe(true)
  })

  it('keeps a Help phase and a help token’s checkpoint and block off the run', async () => {
    const { runId, taskId, token, phaseId } = await running()
    const approvalId = crypto.randomUUID()
    await db()
      .transaction()
      .execute((trx) =>
        openApproval(
          trx,
          {
            id: approvalId,
            runId,
            taskId,
            phaseId,
            kind: 'question',
            question: 'Which?',
            options: [{ id: 'a', label: 'A' }],
          },
          now,
          { recordEvent: true },
        ),
      )
    const asked = await app.inject({
      method: 'POST',
      url: `/api/approvals/${approvalId}/helps`,
      payload: { mode: 'suggest' },
    })
    const helpId = asked.json().id as string
    await claimHelp()
    const helpToken = (
      await app.inject({
        method: 'POST',
        url: `/api/runner/helps/${helpId}/tokens`,
        headers: auth,
      })
    ).json().token as string

    const helpPhase = crypto.randomUUID()
    await send(token, [
      event(
        runId,
        'phase_start',
        { name: 'help', attempt: 1, session_id: S2 },
        { phase_id: helpPhase, agent: 'helper', model: 'opus' },
      ),
    ])
    expect(await phase(helpPhase)).toMatchObject({ name: 'help', status: 'running' })
    expect((await runRow(runId)).current_phase).toBe('build')

    const before = await runRow(runId)
    await send(helpToken, [
      event(runId, 'checkpoint', CHECKPOINT(helpPhase, S2)),
      event(runId, 'error', { blocks: true, cause: 'step_failed', stage: 'help' }),
    ])
    const after = await runRow(runId)
    expect(after.checkpoint).toEqual(before.checkpoint)
    expect(after.status).toBe(before.status)
    expect(after.block).toBeNull()
    expect(await state(taskId)).toBe('needs_approval')
  })

  it('opens the plan gate’s approval once, however often the event arrives', async () => {
    const { runId, taskId, token, phaseId } = await running()
    const approvalId = '00000000-0000-4000-8000-0000000000bb'
    const gate = event(
      runId,
      'approval_requested',
      { approval_id: approvalId, kind: 'plan', question: 'Approve this plan?', context_md: '1. x' },
      { phase_id: phaseId },
    )
    await send(token, [gate])
    await send(token, [gate])
    const approvals = await db().selectFrom('approval_requests').selectAll().execute()
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({
      id: approvalId,
      kind: 'plan',
      options: [{ id: 'approve', label: 'Approve plan' }],
      context_md: '1. x',
    })
    expect(await state(taskId)).toBe('needs_approval')
  })

  it('opens a plan gate whose context is 8 343 characters, whole', async () => {
    const { runId, token, phaseId } = await running()
    const context = 'p'.repeat(8343)
    const response = await send(token, [
      event(
        runId,
        'approval_requested',
        {
          approval_id: '00000000-0000-4000-8000-0000000000bc',
          kind: 'plan',
          question: 'Approve this plan?',
          context_md: context,
        },
        { phase_id: phaseId },
      ),
    ])
    expect(response.statusCode).toBe(200)
    const approval = await db()
      .selectFrom('approval_requests')
      .selectAll()
      .executeTakeFirstOrThrow()
    expect(approval.context_md).toBe(context)
  })
})

// Slice 3: spec runs, handed out by the claim and settled by their events (spec §4, §5).
const act = (taskId: string, action: string, payload?: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/actions/${action}`,
    ...(payload === undefined ? {} : { payload }),
  })

/** A Backlog task with a description and, when asked, a version already saved. */
async function draftable(versions = 0) {
  const { id: projectId } = await seedProject(getTestDb())
  const { id: taskId } = await seedTask(getTestDb(), projectId)
  await getTestDb()
    .updateTable('tasks')
    .set({ description_md: 'Retry failed webhooks.' })
    .where('id', '=', taskId)
    .execute()
  for (let version = 1; version <= versions; version++)
    await getTestDb()
      .insertInto('specs')
      .values({ task_id: taskId, version, body_md: GOOD_SPEC, status: 'draft', criteria: null })
      .execute()
  if (versions > 0)
    await getTestDb()
      .updateTable('tasks')
      .set({ state: 'spec_review' })
      .where('id', '=', taskId)
      .execute()
  return taskId
}

/** A spec run claimed and running, with its token: a first draft, or a redraft of v1. */
async function drafting(redraft = false) {
  const taskId = await draftable(redraft ? 1 : 0)
  if (redraft) await act(taskId, 'redraft', { note: 'Say how long.' })
  else await act(taskId, 'draft-spec')
  const work = (await claim()).json().work
  const token = (
    await app.inject({
      method: 'POST',
      url: `/api/runner/runs/${work.run.id}/tokens`,
      headers: auth,
    })
  ).json().token as string
  return { taskId, runId: work.run.id as string, token, work }
}

const runEnd = (runId: string, outcome: string, reason?: string) =>
  event(runId, 'run_end', { outcome, ...(reason === undefined ? {} : { reason }) })

const saveVersion = (taskId: string, runId: string) =>
  getTestDb()
    .insertInto('specs')
    .values({
      task_id: taskId,
      version: 9,
      body_md: GOOD_SPEC,
      status: 'draft',
      criteria: null,
      run_id: runId,
    })
    .execute()

describe('a spec run', () => {
  it('is handed out as a first draft, leaving the card in Spec draft', async () => {
    const { taskId, work } = await drafting()
    expect(work).toMatchObject({
      kind: 'start',
      run: {
        kind: 'spec',
        number: 1,
        spec_version: null,
        spec: null,
        note: null,
        task: { id: taskId, key: 'PAY-1', description_md: 'Retry failed webhooks.' },
        project: { key: 'PAY', base_branch: 'main' },
      },
    })
    expect(await state(taskId)).toBe('spec_draft')
  })

  it('is handed out as a redraft, with the version it redrafts and the note', async () => {
    const { work } = await drafting(true)
    expect(work.run).toMatchObject({
      kind: 'spec',
      spec_version: 1,
      spec: { version: 1, body_md: GOOD_SPEC },
      note: 'Say how long.',
    })
  })

  it('is skipped and cancelled when its card has left Spec draft before the claim', async () => {
    const taskId = await draftable()
    await act(taskId, 'draft-spec')
    await getTestDb()
      .updateTable('tasks')
      .set({ state: 'backlog' })
      .where('id', '=', taskId)
      .execute()
    expect((await claim()).json()).toEqual({ work: null })
    const run = await getTestDb()
      .selectFrom('runs')
      .select('status')
      .where('task_id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(run.status).toBe('cancelled')
  })

  it('moves its card to Spec review when it ends with a saved version', async () => {
    const { taskId, runId, token } = await drafting()
    await saveVersion(taskId, runId)
    expect((await send(token, [runEnd(runId, 'drafted')])).statusCode).toBe(200)
    expect(await state(taskId)).toBe('spec_review')
    const run = await getTestDb()
      .selectFrom('runs')
      .select(['status', 'failure_reason'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run).toEqual({ status: 'succeeded', failure_reason: null })
  })

  it('fails, and returns its card to Backlog, when it ends without saving one', async () => {
    const { taskId, runId, token } = await drafting()
    await send(token, [runEnd(runId, 'drafted')])
    expect(await state(taskId)).toBe('backlog')
    const run = await getTestDb()
      .selectFrom('runs')
      .select(['status', 'failure_reason'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(run).toEqual({ status: 'failed', failure_reason: 'the spec-writer saved no spec' })
  })

  it('returns a redraft that failed to Spec review', async () => {
    const { taskId, runId, token } = await drafting(true)
    await send(token, [runEnd(runId, 'failed', 'the spec phase failed')])
    expect(await state(taskId)).toBe('spec_review')
  })

  it('pauses on a question and drafts again on the answer', async () => {
    const { taskId, runId } = await drafting()
    const phaseId = crypto.randomUUID()
    await getTestDb()
      .insertInto('phases')
      .values({
        id: phaseId,
        run_id: runId,
        name: 'spec',
        attempt: 1,
        agent: 'spec-writer',
        model: 'opus',
        status: 'running',
        started_at: now,
      })
      .execute()
    const { id } = await getTestDb()
      .transaction()
      .execute((trx) =>
        openApproval(
          trx,
          { runId, taskId, phaseId, kind: 'question', question: 'How often?', options: [] },
          now,
          { recordEvent: true },
        ),
      )
    expect(await state(taskId)).toBe('needs_approval')
    await app.inject({
      method: 'POST',
      url: `/api/approvals/${id}/answer`,
      payload: { text: 'Three' },
    })
    expect(await state(taskId)).toBe('spec_draft')
  })

  it('is blocked when its runner is stopped, and drafts again on Resume', async () => {
    const { taskId, runId, token } = await drafting()
    const checkpoint = {
      stage: 'spec',
      attempt: 1,
      phase_id: null,
      session: null,
      head: null,
      plan_artifact_id: null,
      failing_report_id: null,
    }
    await send(token, [
      event(runId, 'checkpoint', checkpoint),
      event(runId, 'error', { blocks: true, cause: 'runner_stopped', stage: 'spec' }),
    ])
    expect(await state(taskId)).toBe('blocked')
    expect((await act(taskId, 'resume')).json().state).toBe('spec_draft')
  })
})

describe('claiming a re-run', () => {
  const PLAN = { confidence: 'high', steps: [{ files: ['src/a.ts'] }] }
  async function failedRun1(confidence = 'high') {
    const seeded = await seedQueuedRun(db(), { state: 'failed' })
    await db()
      .updateTable('runs')
      .set({ status: 'failed', queued_at: null })
      .where('id', '=', seeded.runId)
      .execute()
    await db()
      .insertInto('artifacts')
      .values({
        run_id: seeded.runId,
        phase_id: null,
        kind: 'plan',
        body_md: 'plan one',
        data: JSON.stringify({ ...PLAN, confidence }),
      })
      .execute()
    const ask = (kind: string, path: string) =>
      db()
        .insertInto('approval_requests')
        .values({
          run_id: seeded.runId,
          kind: kind as 'out_of_plan',
          question: 'May I?',
          options: '[]',
          context_md: 'code',
          status: 'answered',
          answer: JSON.stringify({ option_id: 'allow' }),
          files: JSON.stringify([path]),
          answered_at: now,
        })
        .execute()
    await ask('out_of_plan', 'src/extra.ts')
    await ask('migration', 'server/src/db/migrations/009_x.ts')
    return seeded
  }
  const rerun = (taskId: string, plan: 'keep' | 'again') =>
    app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/rerun`,
      payload: { plan },
    })

  it('hands a kept run its copied plan, and none of the earlier allowances', async () => {
    const { taskId } = await failedRun1()
    expect((await rerun(taskId, 'keep')).statusCode).toBe(200)
    const work = (await claim()).json().work
    expect(work).toMatchObject({
      kind: 'start',
      run: { number: 2, previous_plans: [], plan_answers: [], kept_plan: { from_run: 1 } },
    })
    // The same run, resumed: its allowed files are its plan's alone.
    await db()
      .updateTable('runs')
      .set({
        status: 'queued',
        pending: 'resume',
        queued_at: at(1),
        checkpoint: JSON.stringify({
          stage: 'prepare',
          attempt: 1,
          phase_id: null,
          session: null,
          head: null,
          plan_artifact_id: work.run.kept_plan.artifact_id,
          failing_report_id: null,
        }),
      })
      .where('id', '=', work.run.id)
      .execute()
    const resumed = (await claim()).json().work
    expect(resumed).toMatchObject({
      kind: 'resume',
      allowed_files: ['src/a.ts'],
      approved_migrations: [],
      run: { kept_plan: { from_run: 1 }, previous_plans: [] },
    })
  })

  it('hands a re-planning run the previous plan, with whether it was accepted', async () => {
    const { taskId } = await failedRun1()
    expect((await rerun(taskId, 'again')).statusCode).toBe(200)
    const work = (await claim()).json().work
    expect(work.run).toMatchObject({
      number: 2,
      kept_plan: null,
      previous_plans: [
        {
          run: 1,
          spec_version: 1,
          accepted: true,
          body_md: 'plan one',
          revision: 1,
          referenced: false,
        },
      ],
    })
  })

  const answerPlanGate = (runId: string, text: string, answeredAt: Date = now) =>
    db()
      .insertInto('approval_requests')
      .values({
        run_id: runId,
        kind: 'plan',
        question: 'Approve?',
        options: '[]',
        context_md: 'plan one',
        status: 'answered',
        answer: JSON.stringify({ text }),
        answered_at: answeredAt,
      })
      .execute()

  it('hands a re-planning run the words the owner wrote at earlier plan gates', async () => {
    const { taskId, runId } = await failedRun1()
    await answerPlanGate(runId, '  keep tests in tests/unit  ')
    expect((await rerun(taskId, 'again')).statusCode).toBe(200)
    const work = (await claim()).json().work
    expect(work.run.plan_answers).toEqual([
      { run: 1, spec_version: 1, approved: false, text: 'keep tests in tests/unit', revision: 1 },
    ])
  })

  it('AC5: hands a re-planning run the revision of each answer and the plans they name', async () => {
    const { taskId, runId } = await failedRun1()
    const t = (n: number) => new Date(now.getTime() + n * 1000)
    await db()
      .deleteFrom('artifacts')
      .where('run_id', '=', runId)
      .where('kind', '=', 'plan')
      .execute()
    for (const [n, body] of [
      [1, 'plan A'],
      [2, 'plan B'],
      [3, 'plan C'],
    ] as const)
      await db()
        .insertInto('artifacts')
        .values({
          run_id: runId,
          phase_id: null,
          kind: 'plan',
          body_md: body,
          data: JSON.stringify({ ...PLAN, confidence: 'medium' }),
          created_at: t(n),
        })
        .execute()
    for (const [n, body, text] of [
      [10, 'plan A', 'Remove step 5'],
      [11, 'plan C', 'Rename it'],
    ] as const)
      await db()
        .insertInto('approval_requests')
        .values({
          run_id: runId,
          kind: 'plan',
          question: 'Approve?',
          options: '[]',
          context_md: body,
          status: 'answered',
          answer: JSON.stringify({ text }),
          answered_at: t(n),
        })
        .execute()
    expect((await rerun(taskId, 'again')).statusCode).toBe(200)
    const run = (await claim()).json().work.run
    expect(
      run.previous_plans.map((p: { revision: number; referenced: boolean }) => [
        p.revision,
        p.referenced,
      ]),
    ).toEqual([
      [3, false],
      [1, true],
    ])
    expect(run.plan_answers.map((a: { revision: number }) => a.revision)).toEqual([1, 3])
  })

  it('AC10: hands a run the Build-time answers, apart from the plan answers', async () => {
    const { taskId, runId } = await failedRun1()
    const phase = async (name: 'plan' | 'build') => {
      const id = randomUUID()
      await db()
        .insertInto('phases')
        .values({
          id,
          run_id: runId,
          name,
          attempt: 1,
          agent: 'x',
          model: 'sonnet',
          status: 'succeeded',
          started_at: now,
        })
        .execute()
      return id
    }
    const build = await phase('build')
    const planPhase = await phase('plan')
    const ask = (kind: 'out_of_plan' | 'question', phaseId: string, answer: object, n: number) =>
      db()
        .insertInto('approval_requests')
        .values({
          run_id: runId,
          phase_id: phaseId,
          kind,
          question: 'Which?',
          options: JSON.stringify([{ id: 'x', label: 'Xs' }]),
          status: 'answered',
          answer: JSON.stringify(answer),
          files: kind === 'out_of_plan' ? JSON.stringify(['src/z.ts']) : null,
          answered_at: new Date(now.getTime() + n * 1000),
        })
        .execute()
    await ask('out_of_plan', build, { option_id: 'allow', text: 'ok' }, 20)
    await ask('question', build, { option_id: 'x' }, 21)
    await ask('question', planPhase, { option_id: 'x' }, 22)
    await answerPlanGate(runId, 'plan words')
    expect((await rerun(taskId, 'again')).statusCode).toBe(200)
    const run = (await claim()).json().work.run
    expect(run.build_answers).toEqual([
      {
        run: 1,
        spec_version: 1,
        kind: 'out_of_plan',
        decision: 'allow',
        request: 'src/z.ts',
        text: 'ok',
      },
      {
        run: 1,
        spec_version: 1,
        kind: 'question',
        decision: 'answered',
        request: 'Which?',
        text: 'Xs',
      },
    ])
    expect(run.plan_answers.map((a: { text: string }) => a.text)).toEqual(['plan words'])
  })

  it('hands a run that keeps its plan the answers, and no previous plans', async () => {
    const { taskId, runId } = await failedRun1()
    await answerPlanGate(runId, 'keep tests in tests/unit')
    expect((await rerun(taskId, 'keep')).statusCode).toBe(200)
    const run = (await claim()).json().work.run
    expect(run.plan_answers).toEqual([
      { run: 1, spec_version: 1, approved: false, text: 'keep tests in tests/unit', revision: 1 },
    ])
    expect(run.previous_plans).toEqual([])
  })

  const approvePlanGate = (runId: string, text: string) =>
    db()
      .insertInto('approval_requests')
      .values({
        run_id: runId,
        kind: 'plan',
        question: 'Approve?',
        options: '[]',
        context_md: 'plan one',
        status: 'answered',
        answer: JSON.stringify({ option_id: 'approve', text }),
        answered_at: now,
      })
      .execute()

  it('hands a run its plan note, and a Re-run with this plan the same one', async () => {
    const { taskId, runId } = await failedRun1('medium')
    await approvePlanGate(runId, ' Keep tests in tests/unit. ')
    expect((await rerun(taskId, 'keep')).statusCode).toBe(200)
    const work = (await claim()).json().work
    expect(work.run.plan_note).toBe('Keep tests in tests/unit.')
  })

  it('hands a run with a high-confidence plan no plan note', async () => {
    const { taskId } = await failedRun1()
    expect((await rerun(taskId, 'keep')).statusCode).toBe(200)
    expect((await claim()).json().work.run.plan_note).toBeNull()
  })

  it('carries the current run own answers when it resumes', async () => {
    const { taskId, runId } = await failedRun1()
    await answerPlanGate(runId, 'from run one')
    expect((await rerun(taskId, 'again')).statusCode).toBe(200)
    const work = (await claim()).json().work
    await answerPlanGate(work.run.id, 'from run two', at(1))
    await db()
      .updateTable('runs')
      .set({
        status: 'queued',
        pending: 'resume',
        queued_at: at(1),
        checkpoint: JSON.stringify({
          stage: 'prepare',
          attempt: 1,
          phase_id: null,
          session: null,
          head: null,
          plan_artifact_id: null,
          failing_report_id: null,
        }),
      })
      .where('id', '=', work.run.id)
      .execute()
    const resumed = (await claim()).json().work
    expect(resumed.kind).toBe('resume')
    expect(resumed.run.plan_answers).toEqual([
      { run: 1, spec_version: 1, approved: false, text: 'from run one', revision: 1 },
      { run: 2, spec_version: 1, approved: false, text: 'from run two', revision: null },
    ])
  })
})

describe('the links a claim carries', () => {
  const ZLC = {
    key: 'ZLC',
    name: 'Zellige',
    note: 'the component kit',
    repo_path: '/repos/ZLC',
    repo_kept: false,
    github_repo: 'owner/zellige',
    base_branch: 'main',
  }

  /** Links the project to a ZLC project, so a claim of one of its tasks carries it. */
  async function linkTo(projectId: string) {
    const { id } = await seedProject(db(), { key: 'ZLC', github_repo: ZLC.github_repo })
    await db().updateTable('projects').set({ name: ZLC.name }).where('id', '=', id).execute()
    await db()
      .insertInto('project_links')
      .values({ project_id: projectId, linked_project_id: id, note: ZLC.note })
      .execute()
  }

  it('hands a delivery start its links', async () => {
    const { projectId } = await seedQueuedRun(db())
    await linkTo(projectId)
    expect((await claim()).json().work).toMatchObject({ kind: 'start', run: { links: [ZLC] } })
  })

  it('hands a delivery resume its links', async () => {
    const { projectId } = await queuedResume()
    await linkTo(projectId)
    expect((await claim()).json().work).toMatchObject({ kind: 'resume', run: { links: [ZLC] } })
  })

  it('hands a spec start its links', async () => {
    const taskId = await draftable()
    const task = await db()
      .selectFrom('tasks')
      .select('project_id')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    await linkTo(task.project_id)
    await act(taskId, 'draft-spec')
    expect((await claim()).json().work).toMatchObject({
      kind: 'start',
      run: { kind: 'spec', links: [ZLC] },
    })
  })

  it('hands a spec resume its links', async () => {
    const { runId, projectId } = await queuedResume()
    await db().updateTable('runs').set({ kind: 'spec' }).where('id', '=', runId).execute()
    await linkTo(projectId)
    expect((await claim()).json().work).toMatchObject({
      kind: 'resume',
      run: { kind: 'spec', links: [ZLC] },
    })
  })

  it('R8: says which clones the board keeps, for the project and for a link', async () => {
    const { projectId } = await seedQueuedRun(db())
    await linkTo(projectId)
    await db().deleteFrom('project_paths').execute()
    const { run } = (await claim()).json().work
    expect(run.project).toMatchObject({ repo_path: null, repo_kept: true })
    expect(run.links).toEqual([{ ...ZLC, repo_path: null, repo_kept: true }])
  })

  it('hands an empty list when the project links to nothing', async () => {
    await seedQueuedRun(db())
    expect((await claim()).json().work.run.links).toEqual([])
  })
})

describe('the title lane', () => {
  const claimKinds = (kinds: string[]) =>
    app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: auth,
      payload: { runner_id: 'r1', wait_ms: 0, kinds },
    })

  async function titleRun(state: 'backlog' | 'spec_review' | 'ready' = 'backlog', key = 'TIT') {
    const project = await seedProject(getTestDb(), { key })
    const task = await seedTask(getTestDb(), project.id, { state })
    const runId = await seedTitleRun(getTestDb(), task.id)
    return { taskId: task.id, runId }
  }

  it('hands a title run only to a claim for title, and starts it without moving the card', async () => {
    const { taskId, runId } = await titleRun()
    expect((await claimKinds(['spec', 'delivery'])).json().work).toBeNull()
    const work = (await claimKinds(['title'])).json().work
    expect(work).toMatchObject({ kind: 'start', run: { id: runId, kind: 'title', spec: null } })
    expect(await state(taskId)).toBe('backlog')
    const row = await getTestDb()
      .selectFrom('runs')
      .select(['status', 'runner_id'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ status: 'running', runner_id: 'r1' })
  })

  it('leaves a delivery run to the main lane', async () => {
    await seedQueuedRun(getTestDb())
    expect((await claimKinds(['title'])).json().work).toBeNull()
    expect((await claimKinds(['spec', 'delivery'])).json().work).toMatchObject({
      run: { kind: 'delivery' },
    })
  })

  it('leaves a title run queued for a claim that names no kinds, as a daemon from before the lane sends', async () => {
    const { runId } = await titleRun()
    expect((await claim()).json().work).toBeNull()
    const row = await getTestDb()
      .selectFrom('runs')
      .select(['status', 'runner_id'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ status: 'queued', runner_id: null })
    expect((await claimKinds(['title'])).json().work.run.id).toBe(runId)
  })

  it('claims a title run while another task’s delivery run is carried', async () => {
    await seedQueuedRun(getTestDb())
    await claim()
    const { runId } = await titleRun()
    expect((await claimKinds(['title'])).json().work.run.id).toBe(runId)
  })

  it('cancels a title run whose card left Backlog and Spec review', async () => {
    const { runId } = await titleRun('ready')
    expect((await claimKinds(['title'])).json().work).toBeNull()
    const row = await getTestDb()
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(row.status).toBe('cancelled')
  })

  it('asks the runner to stop a title run the sweeper failed, and an ordinary one it does not', async () => {
    const { runId } = await titleRun()
    await claimKinds(['title'])
    const beat = async () =>
      (
        await app.inject({
          method: 'POST',
          url: '/api/runner/heartbeat',
          headers: auth,
          payload: { runner_id: 'r1', run_ids: [runId] },
        })
      ).json()
    expect((await beat()).cancel).toEqual([])
    await getTestDb()
      .updateTable('runs')
      .set({ status: 'failed', failure_reason: 'the runner was lost' })
      .where('id', '=', runId)
      .execute()
    expect((await beat()).cancel).toEqual([runId])
  })

  it('ends a title run without moving the card', async () => {
    const { taskId, runId } = await titleRun()
    await claimKinds(['title'])
    const token = (
      await app.inject({ method: 'POST', url: `/api/runner/runs/${runId}/tokens`, headers: auth })
    ).json().token as string
    const end = (outcome: string, reason?: string) =>
      send(token, [event(runId, 'run_end', { outcome, ...(reason ? { reason } : {}) })])
    const status = async () =>
      await getTestDb()
        .selectFrom('runs')
        .select(['status', 'failure_reason'])
        .where('id', '=', runId)
        .executeTakeFirstOrThrow()

    expect((await end('suggested')).statusCode).toBe(200)
    expect(await status()).toEqual({
      status: 'failed',
      failure_reason: 'the title agent suggested no title',
    })
    await getTestDb()
      .insertInto('artifacts')
      .values({ run_id: runId, kind: 'title', body_md: 'T', data: JSON.stringify({ title: 'T' }) })
      .execute()
    await end('suggested')
    expect((await status()).status).toBe('succeeded')
    expect(await state(taskId)).toBe('backlog')
  })
})

describe('one run at a time in a project', () => {
  const service = () => new RunnerService(db(), app.bus, () => now, TEST_MACHINE_ID)
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
  const MAIN = ['spec', 'delivery'] as const
  const tokenOf = async (runId: string) =>
    (
      await app.inject({
        method: 'POST',
        url: `/api/runner/runs/${runId}/tokens`,
        headers: auth,
      })
    ).json().token as string

  /** Project A: a running run, and queued ones older than any other work. */
  async function projectA(queuedBehind = 1) {
    const running = await seedRunningRun(db(), { projectKey: 'AAA', number: 1 })
    const queued: { taskId: string; runId: string }[] = []
    for (let n = 0; n < queuedBehind; n++) {
      const run = await seedQueuedRun(db(), { projectId: running.projectId, number: n + 2 })
      await db()
        .updateTable('runs')
        .set({ queued_at: at(-100 + n) })
        .where('id', '=', run.runId)
        .execute()
      queued.push(run)
    }
    return { running, queued }
  }
  /** Project B's queued spec run. */
  async function projectBSpec() {
    const b = await seedQueuedRun(db(), { projectKey: 'BBB', state: 'spec_draft' })
    await db()
      .updateTable('runs')
      .set({ kind: 'spec', spec_version: null })
      .where('id', '=', b.runId)
      .execute()
    return b
  }

  interface HeldRow {
    name: string
    queuedBehind: number
    freeA: boolean
    expected: 'B' | 'A'
  }
  const HELD: HeldRow[] = [
    { name: 'a running run holds back its project', queuedBehind: 1, freeA: false, expected: 'B' },
    { name: 'twenty-five held back use no attempt', queuedBehind: 25, freeA: false, expected: 'B' },
    { name: 'a paused run no longer holds', queuedBehind: 1, freeA: true, expected: 'A' },
  ]
  it.each(HELD)('claims across projects: $name', async ({ queuedBehind, freeA, expected }) => {
    const { running, queued } = await projectA(queuedBehind)
    const b = await projectBSpec()
    if (freeA)
      await db()
        .updateTable('runs')
        .set({ status: 'paused' })
        .where('id', '=', running.runId)
        .execute()
    const work = (await service().claim('r1', 0, MAIN)) as { run: { id: string } }
    expect(work.run.id).toBe(expected === 'B' ? b.runId : queued[0]!.runId)
    expect((await runRow(queued[0]!.runId)).status).toBe(expected === 'B' ? 'queued' : 'running')
  })

  it('holds back a queued resume while another run of its project runs, then takes it', async () => {
    const running = await seedRunningRun(db(), { projectKey: 'AAA', number: 1 })
    const resume = await seedRunningRun(db(), { projectId: running.projectId, number: 2 })
    await db()
      .updateTable('runs')
      .set({
        status: 'queued',
        pending: 'resume',
        queued_at: at(-5),
        checkpoint: JSON.stringify(CHECKPOINT(resume.phaseId, resume.sessionId)),
      })
      .where('id', '=', resume.runId)
      .execute()
    expect(await service().claim('r1', 0, MAIN)).toBeNull()
    await db()
      .updateTable('runs')
      .set({ status: 'blocked' })
      .where('id', '=', running.runId)
      .execute()
    expect(await service().claim('r1', 0, MAIN)).toMatchObject({
      kind: 'resume',
      run: { id: resume.runId },
    })
  })

  const ROUNDS = Array.from({ length: 12 }, (_, round) => ({ round }))
  it.each(ROUNDS)('takes one run for two claims made together (round $round)', async () => {
    const first = await seedQueuedRun(db(), { projectKey: 'AAA', number: 1 })
    await seedQueuedRun(db(), { projectId: first.projectId, number: 2 })
    const results = await Promise.all([
      service().claim('r1', 0, MAIN),
      service().claim('r2', 0, MAIN),
    ])
    expect(results.filter((work) => work !== null)).toHaveLength(1)
    const running = await db()
      .selectFrom('runs')
      .select('id')
      .where('status', '=', 'running')
      .execute()
    expect(running).toHaveLength(1)
  })

  it('returns at once on a message sent between the first attempt and the wait', async () => {
    const { running, queued } = await projectA()
    const svc = service()
    const internals = svc as unknown as {
      tryClaim: (runnerId: string, kinds: readonly string[]) => Promise<unknown>
    }
    const original = internals.tryClaim.bind(svc)
    let calls = 0
    internals.tryClaim = async (runnerId, kinds) => {
      const result = await original(runnerId, kinds)
      if (++calls === 1) {
        // After the first attempt found nothing and before the wait: free the project, publish,
        // and let the message be delivered, so only a claim already subscribed has kept it.
        await db()
          .updateTable('runs')
          .set({ status: 'blocked' })
          .where('id', '=', running.runId)
          .execute()
        const delivered = app.bus.next('run.queued', 5_000)
        await publish(db(), { topic: 'run.queued', runId: running.runId })
        await delivered
      }
      return result
    }
    const started = Date.now()
    const claimed = await svc.claim('r1', 5_000, MAIN)
    expect(claimed).toMatchObject({ run: { id: queued[0]!.runId } })
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  it('holds back no cleanup and no title run, and a running title run holds nothing', async () => {
    const { running, queued } = await projectA()
    const cleanup = await seedRunningRun(db(), { projectId: running.projectId, number: 5 })
    await db()
      .updateTable('runs')
      .set({ status: 'cancelled', pending: 'cleanup', queued_at: at(-200), worktree_path: '/wt/x' })
      .where('id', '=', cleanup.runId)
      .execute()
    const titleTask = await seedTask(db(), running.projectId, { number: 6, state: 'backlog' })
    const titleRun = await seedTitleRun(db(), titleTask.id)
    expect(await service().claim('r1', 0, ['title', 'rephrase', 'spec', 'delivery'])).toMatchObject(
      { kind: 'cleanup', run: { id: cleanup.runId } },
    )
    expect(await service().claim('r1', 0, ['title', 'rephrase'])).toMatchObject({
      run: { id: titleRun },
    })
    await db()
      .updateTable('runs')
      .set({ status: 'blocked' })
      .where('id', '=', running.runId)
      .execute()
    await db().updateTable('runs').set({ status: 'running' }).where('id', '=', titleRun).execute()
    expect(await service().claim('r1', 0, MAIN)).toMatchObject({ run: { id: queued[0]!.runId } })
  })

  interface PathContext {
    runId: string
    taskId: string
    phaseId: string
    token: string
  }
  interface PathRow {
    name: string
    take: (context: PathContext) => Promise<void>
  }
  const approval = (kind: 'plan' | 'question') => async (c: PathContext) => {
    await db()
      .transaction()
      .execute((trx) =>
        openApproval(
          trx,
          {
            runId: c.runId,
            taskId: c.taskId,
            phaseId: c.phaseId,
            kind,
            question: 'Which colour?',
            options: kind === 'plan' ? [] : [{ id: 'a', label: 'Red' }],
            ...(kind === 'plan' ? { context_md: 'The plan' } : {}),
          },
          now,
          { recordEvent: true },
        ),
      )
  }
  const PATHS: PathRow[] = [
    {
      name: 'a run_end effect',
      take: async (c) => {
        await send(c.token, [event(c.runId, 'run_end', { outcome: 'failed', reason: 'x' })])
      },
    },
    {
      name: 'a cancelled run’s run_end',
      take: async (c) => {
        await db()
          .updateTable('tasks')
          .set({ state: 'failed' })
          .where('id', '=', c.taskId)
          .execute()
        await send(c.token, [
          event(c.runId, 'run_end', { outcome: 'cancelled', reason: 'cancelled by the owner' }),
        ])
      },
    },
    {
      name: 'a block effect',
      take: async (c) => {
        await send(c.token, [
          event(c.runId, 'error', {
            blocks: true,
            cause: 'step_failed',
            stage: 'push',
            command: 'make ship',
            output: 'no',
          }),
        ])
      },
    },
    { name: 'a plan approval opened', take: approval('plan') },
    { name: 'a question opened', take: approval('question') },
    {
      name: 'the sweeper losing a stale run',
      take: async (c) => {
        let clock = new Date(Date.now())
        const sweeper = new Sweeper(db(), () => clock, 60_000, { warn: () => undefined })
        for (const step of [0, 60_000, 60_000]) {
          clock = new Date(clock.getTime() + step)
          await sweeper.tick()
        }
        expect((await runRow(c.runId)).status).toBe('blocked')
      },
    },
  ]
  it.each(PATHS)('wakes a waiting claim when $name frees the project', async ({ take }) => {
    const { running, queued } = await projectA()
    const token = await tokenOf(running.runId)
    const started = Date.now()
    const pending = service().claim('r1', 30_000, MAIN)
    await sleep(200)
    await take({ runId: running.runId, taskId: running.taskId, phaseId: running.phaseId, token })
    expect(await pending).toMatchObject({ run: { id: queued[0]!.runId } })
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  const waitingFor = (taskId: string) => new TaskRepository(db()).get(taskId)
  interface WaitingRow {
    name: string
    setA: Record<string, unknown> | null
    queuedWaiting: boolean
    expectKey: boolean
  }
  const WAITING: WaitingRow[] = [
    { name: 'another run is running', setA: {}, queuedWaiting: true, expectKey: true },
    { name: 'it is paused', setA: { status: 'paused' }, queuedWaiting: true, expectKey: false },
    { name: 'it is blocked', setA: { status: 'blocked' }, queuedWaiting: true, expectKey: false },
    { name: 'it ended', setA: { status: 'succeeded' }, queuedWaiting: true, expectKey: false },
    { name: 'nothing runs', setA: null, queuedWaiting: true, expectKey: false },
    { name: 'the waiting run is not queued', setA: {}, queuedWaiting: false, expectKey: false },
  ]
  it.each(WAITING)('reads waiting_for when $name', async ({ setA, queuedWaiting, expectKey }) => {
    const { running, queued } = await projectA()
    if (setA === null) await db().deleteFrom('runs').where('id', '=', running.runId).execute()
    else if (Object.keys(setA).length > 0)
      await db().updateTable('runs').set(setA).where('id', '=', running.runId).execute()
    if (!queuedWaiting)
      await db()
        .updateTable('runs')
        .set({ status: 'paused', queued_at: null })
        .where('id', '=', queued[0]!.runId)
        .execute()
    expect((await waitingFor(queued[0]!.taskId))?.waiting_for).toEqual(
      expectKey ? { keys: ['AAA-1'], one_frees: true } : null,
    )
  })

  it('names the run that has run longest when two run', async () => {
    const { running, queued } = await projectA()
    const second = await seedRunningRun(db(), { projectId: running.projectId, number: 9 })
    await db()
      .updateTable('runs')
      .set({ started_at: at(-50) })
      .where('id', '=', second.runId)
      .execute()
    await db()
      .updateTable('runs')
      .set({ started_at: at(-10) })
      .where('id', '=', running.runId)
      .execute()
    expect((await waitingFor(queued[0]!.taskId))?.waiting_for).toEqual({
      keys: ['AAA-9', 'AAA-1'],
      one_frees: false,
    })
  })

  interface TellRow {
    name: string
    queuedBehind: number
    otherProject: boolean
  }
  const TELL: TellRow[] = [
    { name: 'two waiting tasks', queuedBehind: 2, otherProject: true },
    { name: 'one waiting task', queuedBehind: 1, otherProject: true },
  ]
  it.each(TELL)('tells each waiting task of the project: $name', async ({ queuedBehind }) => {
    const { running, queued } = await projectA(queuedBehind)
    const other = await seedQueuedRun(db(), { projectKey: 'OTH' })
    const seen: string[] = []
    const off = app.bus.subscribe((m: BoardMessage) => {
      if (m.topic === 'task.updated') seen.push(m.taskId)
    })
    try {
      const token = await tokenOf(running.runId)
      await send(token, [event(running.runId, 'run_end', { outcome: 'failed', reason: 'x' })])
      await sleep(300)
      for (const run of queued) expect(seen).toContain(run.taskId)
      expect(seen).not.toContain(other.taskId)
      if (queuedBehind < 2) return
      seen.length = 0
      const work = (await service().claim('r1', 0, MAIN)) as { run: { id: string } }
      expect(work.run.id).toBe(queued[0]!.runId)
      await sleep(300)
      expect(seen).toContain(queued[1]!.taskId)
      expect((await waitingFor(queued[1]!.taskId))?.waiting_for).toEqual({
        keys: ['AAA-2'],
        one_frees: true,
      })
    } finally {
      off()
    }
  })
})

/** A running run's mode, or a queued one's: `new` is a run never claimed. */
type Mode = 'iso' | 'plain' | 'new'
const stored = (mode: Mode) => (mode === 'new' ? null : mode === 'iso')

/** Project AAA at `limit`, with runs running and queued in the modes given, oldest first. */
async function limited(limit: number, running: Mode[], queued: Mode[]) {
  const first = await seedQueuedRun(db(), { projectKey: 'AAA', number: 100 })
  await db().deleteFrom('runs').where('id', '=', first.runId).execute()
  await db()
    .updateTable('projects')
    .set({ run_limit: limit })
    .where('id', '=', first.projectId)
    .execute()
  const runningRuns = []
  for (const [index, mode] of running.entries()) {
    const run = await seedRunningRun(db(), { projectId: first.projectId, number: index + 1 })
    await db()
      .updateTable('runs')
      .set({ isolated: stored(mode), started_at: at(-1_000 + index) })
      .where('id', '=', run.runId)
      .execute()
    runningRuns.push(run)
  }
  const queuedRuns = []
  for (const [index, mode] of queued.entries()) {
    const run = await seedQueuedRun(db(), { projectId: first.projectId, number: index + 20 })
    await db()
      .updateTable('runs')
      .set({ isolated: stored(mode), queued_at: at(-500 + index) })
      .where('id', '=', run.runId)
      .execute()
    queuedRuns.push(run)
  }
  return { projectId: first.projectId, running: runningRuns, queued: queuedRuns }
}

describe('a project’s run limit', () => {
  const service = () => new RunnerService(db(), app.bus, () => now, TEST_MACHINE_ID)
  const MAIN = ['spec', 'delivery'] as const
  const many = <T>(count: number, value: T): T[] => Array.from({ length: count }, () => value)

  interface LimitRow {
    name: string
    limit: number
    running: Mode[]
    queued: Mode[]
    /** The place among AAA's queued runs of the one claimed; null for the other project's. */
    claimed: number | null
  }
  const LIMITS: LimitRow[] = [
    { name: 'limit 1, one running', limit: 1, running: ['plain'], queued: ['new'], claimed: null },
    { name: 'limit 1, none running', limit: 1, running: [], queued: ['new'], claimed: 0 },
    {
      name: 'limit 1 after a lowering',
      limit: 1,
      running: ['iso'],
      queued: ['new'],
      claimed: null,
    },
    { name: 'limit 2, none running', limit: 2, running: [], queued: ['new'], claimed: 0 },
    {
      name: 'limit 2, beside an isolated run',
      limit: 2,
      running: ['iso'],
      queued: ['new'],
      claimed: 0,
    },
    {
      name: 'limit 2, isolated beside a plain',
      limit: 2,
      running: ['plain'],
      queued: ['new'],
      claimed: 0,
    },
    {
      name: 'limit 2, plain beside isolated',
      limit: 2,
      running: ['iso'],
      queued: ['plain'],
      claimed: 0,
    },
    {
      name: 'limit 2, never a second plain',
      limit: 2,
      running: ['plain'],
      queued: ['plain'],
      claimed: null,
    },
    {
      name: 'limit 2, a held plain is passed',
      limit: 2,
      running: ['plain'],
      queued: ['plain', 'new'],
      claimed: 1,
    },
    { name: 'limit 2, full', limit: 2, running: ['iso', 'iso'], queued: ['new'], claimed: null },
    {
      name: 'limit 3, two running',
      limit: 3,
      running: ['iso', 'plain'],
      queued: ['plain', 'iso'],
      claimed: 1,
    },
    {
      name: 'limit 3, full',
      limit: 3,
      running: ['iso', 'iso', 'iso'],
      queued: ['new'],
      claimed: null,
    },
    {
      name: '25 held back and older',
      limit: 2,
      running: ['iso', 'iso'],
      queued: many(25, 'new'),
      claimed: null,
    },
  ]
  it.each(LIMITS)(
    'claims under the limit: $name (AC5)',
    async ({ limit, running, queued, claimed }) => {
      const a = await limited(limit, running, queued)
      const b = await seedQueuedRun(db(), { projectKey: 'BBB' })
      const work = (await service().claim('r1', 0, MAIN)) as { run: { id: string } }
      const expected = claimed === null ? b.runId : a.queued[claimed]!.runId
      expect(work.run.id).toBe(expected)
      if (claimed !== null && queued[claimed] === 'new')
        expect((await runRow(expected)).isolated).toBe(limit > 1)
      const rows = await db()
        .selectFrom('runs')
        .innerJoin('tasks', 'tasks.id', 'runs.task_id')
        .select('runs.isolated')
        .where('tasks.project_id', '=', a.projectId)
        .where('runs.status', '=', 'running')
        .execute()
      expect(rows.length).toBeLessThanOrEqual(Math.max(limit, running.length))
      expect(rows.filter((row) => row.isolated !== true).length).toBeLessThanOrEqual(1)
    },
  )

  it.each([
    { first: 1, then: 3, isolated: false },
    { first: 3, then: 1, isolated: true },
  ])(
    'keeps the mode of a first claim at limit $first through a resume at $then (AC6)',
    async ({ first, then, isolated }) => {
      const a = await limited(first, [], ['new'])
      const claimedAt = (await service().claim('r1', 0, MAIN)) as { run: { isolation: unknown } }
      expect(claimedAt.run.isolation !== null).toBe(isolated)
      await db()
        .updateTable('projects')
        .set({ run_limit: then })
        .where('id', '=', a.projectId)
        .execute()
      await db()
        .updateTable('runs')
        .set({ status: 'queued', pending: 'resume', queued_at: at(0) })
        .where('id', '=', a.queued[0]!.runId)
        .execute()
      const resumed = (await service().claim('r1', 0, MAIN)) as {
        kind: string
        run: { isolation: unknown }
      }
      expect(resumed.kind).toBe('resume')
      expect(resumed.run.isolation !== null).toBe(isolated)
      expect((await runRow(a.queued[0]!.runId)).isolated).toBe(isolated)
    },
  )

  it.each(Array.from({ length: 10 }, (_, round) => ({ round })))(
    'takes exactly two of four claims made together at limit 2 (round $round) (AC7)',
    async () => {
      await limited(2, [], many(4, 'new'))
      const results = await Promise.all(
        ['r1', 'r2', 'r3', 'r4'].map((runner) => service().claim(runner, 0, MAIN)),
      )
      expect(results.filter((work) => work !== null)).toHaveLength(2)
      const running = await db()
        .selectFrom('runs')
        .select('id')
        .where('status', '=', 'running')
        .execute()
      expect(running).toHaveLength(2)
    },
  )

  it('wakes a waiting claim and the waiting card on a raised limit (AC8)', async () => {
    const a = await limited(1, ['plain'], ['new'])
    const patch = (run_limit: number) =>
      app.inject({ method: 'PATCH', url: '/api/projects/AAA', payload: { run_limit } })
    const seen: string[] = []
    const off = app.bus.subscribe((m: BoardMessage) => {
      if (m.topic === 'task.updated') seen.push(m.taskId)
    })
    try {
      const started = Date.now()
      const pending = service().claim('r1', 30_000, MAIN)
      await new Promise((done) => setTimeout(done, 300))
      seen.length = 0
      expect((await patch(2)).statusCode).toBe(200)
      expect(await pending).toMatchObject({ run: { id: a.queued[0]!.runId } })
      expect(Date.now() - started).toBeLessThan(10_000)
      await new Promise((done) => setTimeout(done, 300))
      expect(seen).toContain(a.queued[0]!.taskId)
      expect((await patch(1)).statusCode).toBe(200)
      for (const id of [a.running[0]!.runId, a.queued[0]!.runId])
        expect(await runRow(id)).toMatchObject({ status: 'running', cancel_requested: false })
    } finally {
      off()
    }
  })

  it.each([
    { limit: 3, isolated: true },
    { limit: 1, isolated: false },
  ])(
    'carries the mode on a claim, a resume and a cleanup at limit $limit (AC9)',
    async ({ limit, isolated }) => {
      const a = await limited(limit, [], ['new'])
      const project = (values: { run_image: string; container_env: string[] }) =>
        db().updateTable('projects').set(values).where('id', '=', a.projectId).execute()
      const before = { run_image: 'acme/one', container_env: ['NPM_TOKEN'] }
      const after = { run_image: 'acme/two', container_env: ['OTHER'] }
      await project(before)
      const runId = a.queued[0]!.runId
      const first = (await service().claim('r1', 0, MAIN)) as { run: { isolation: unknown } }
      expect(first.run.isolation).toEqual(isolated ? before : null)
      await project(after)
      await db()
        .updateTable('runs')
        .set({ status: 'queued', pending: 'resume', queued_at: at(0) })
        .where('id', '=', runId)
        .execute()
      const resumed = (await service().claim('r1', 0, MAIN)) as { run: { isolation: unknown } }
      expect(resumed.run.isolation).toEqual(isolated ? after : null)
      await db()
        .updateTable('runs')
        .set({ status: 'cancelled', pending: 'cleanup', queued_at: at(0), worktree_path: '/wt/x' })
        .where('id', '=', runId)
        .execute()
      expect(await service().claim('r1', 0, MAIN)).toEqual({
        kind: 'cleanup',
        run: {
          id: runId,
          repo_path: '/repos/AAA',
          worktree_path: '/wt/x',
          isolated,
          project_key: 'AAA',
        },
      })
    },
  )

  interface WaitingRow {
    name: string
    limit: number
    running: Mode[]
    queued: Mode
    queuedStatus?: 'paused'
    /** The places among the running runs of those named, and whether one ending frees it. */
    expected: { named: number[]; one_frees: boolean } | null
  }
  const named = (places: number[], one_frees: boolean) => ({ named: places, one_frees })
  const WAITING: WaitingRow[] = [
    { name: 'below the limit', limit: 2, running: ['iso'], queued: 'new', expected: null },
    {
      name: 'below, isolated beside a plain',
      limit: 2,
      running: ['plain'],
      queued: 'new',
      expected: null,
    },
    {
      name: 'below, plain beside isolated',
      limit: 2,
      running: ['iso'],
      queued: 'plain',
      expected: null,
    },
    {
      name: 'below, plain beside a plain',
      limit: 3,
      running: ['iso', 'plain'],
      queued: 'plain',
      expected: named([1], true),
    },
    {
      name: 'never claimed at limit 1',
      limit: 1,
      running: ['plain'],
      queued: 'new',
      expected: named([0], true),
    },
    {
      name: 'isolated at limit 1',
      limit: 1,
      running: ['plain'],
      queued: 'iso',
      expected: named([0], true),
    },
    {
      name: 'at the limit',
      limit: 2,
      running: ['iso', 'iso'],
      queued: 'new',
      expected: named([0, 1], true),
    },
    {
      name: 'at it, with a plain running',
      limit: 2,
      running: ['iso', 'plain'],
      queued: 'new',
      expected: named([0, 1], true),
    },
    {
      name: 'at it, plain beside a plain',
      limit: 2,
      running: ['iso', 'plain'],
      queued: 'plain',
      expected: named([1], true),
    },
    {
      name: 'at it, plain beside isolated',
      limit: 2,
      running: ['iso', 'iso'],
      queued: 'plain',
      expected: named([0, 1], true),
    },
    {
      name: 'over the limit',
      limit: 2,
      running: ['iso', 'iso', 'iso'],
      queued: 'new',
      expected: named([0, 1, 2], false),
    },
    {
      name: 'over it, plain beside a plain',
      limit: 1,
      running: ['iso', 'plain'],
      queued: 'plain',
      expected: named([0, 1], false),
    },
    {
      name: 'a run not queued',
      limit: 1,
      running: ['plain'],
      queued: 'new',
      queuedStatus: 'paused',
      expected: null,
    },
  ]
  it.each(WAITING)('reads waiting_for $name (AC13)', async (row) => {
    const a = await limited(row.limit, row.running, [row.queued])
    if (row.queuedStatus !== undefined)
      await db()
        .updateTable('runs')
        .set({ status: row.queuedStatus, queued_at: null })
        .where('id', '=', a.queued[0]!.runId)
        .execute()
    const view = await new TaskRepository(db()).get(a.queued[0]!.taskId)
    expect(view?.waiting_for).toEqual(
      row.expected === null
        ? null
        : {
            keys: row.expected.named.map((place) => `AAA-${place + 1}`),
            one_frees: row.expected.one_frees,
          },
    )
  })
})
