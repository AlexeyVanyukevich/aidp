import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  closeTestDb,
  getTestDb,
  resetDb,
  seedApproval,
  seedHelp,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { seedQueuedRun } from './fixtures.js'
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

async function post(url: string, runnerId: string) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/runner${url}`,
    headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
    payload: { runner_id: runnerId, wait_ms: 0 },
  })
  expect(response.statusCode).toBe(200)
  return response.json()
}
const claimRun = async (runnerId: string) => (await post('/claim', runnerId)).work
const claimHelp = async (runnerId: string) =>
  (await post('/helps/claim', runnerId)).help as { id: string } | null

const runRow = (id: string) =>
  db().selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

interface Seeded {
  projectKey?: string
  holder: string | null
  status: 'queued' | 'paused' | 'blocked' | 'succeeded' | 'cancelled'
  state: TaskState
  pending?: 'resume' | 'cleanup'
}

/** A delivery run of a new project's task, as it stands once a runner has had it. */
async function run(values: Seeded) {
  const seeded = await seedQueuedRun(db(), {
    state: values.state,
    projectKey: values.projectKey ?? 'PAY',
  })
  await db()
    .updateTable('runs')
    .set({
      status: values.status,
      runner_id: values.holder,
      pending: values.pending ?? null,
      queued_at: values.status === 'queued' || values.pending !== undefined ? new Date() : null,
      ...(values.status === 'blocked'
        ? { block: JSON.stringify({ cause: 'runner_lost', stage: 'build' }) }
        : {}),
    })
    .where('id', '=', seeded.runId)
    .execute()
  return seeded
}

describe('held work on a local board', () => {
  it('leaves a held resume for its holder and hands newer work to another (AC1)', async () => {
    const held = await run({ holder: 'A', status: 'queued', state: 'running', pending: 'resume' })
    const fresh = await seedQueuedRun(db(), { projectKey: 'SHOP' })

    expect(await claimRun('B')).toMatchObject({ kind: 'start', run: { id: fresh.runId } })
    expect(await runRow(held.runId)).toMatchObject({ status: 'queued', pending: 'resume' })
    expect(await claimRun('A')).toMatchObject({ kind: 'resume', run: { id: held.runId } })
  })

  it('hands a held run’s cleanup to its holder alone (AC2)', async () => {
    const held = await run({
      holder: 'A',
      status: 'cancelled',
      state: 'failed',
      pending: 'cleanup',
    })

    expect(await claimRun('B')).toBeNull()
    expect(await runRow(held.runId)).toMatchObject({ pending: 'cleanup' })
    expect(await claimRun('A')).toMatchObject({ kind: 'cleanup', run: { id: held.runId } })
  })

  it('gives a cancelled run’s cleanup to its holder and the re-run to another (AC9)', async () => {
    const old = await run({ holder: 'A', status: 'blocked', state: 'blocked' })
    await db()
      .insertInto('artifacts')
      .values({
        run_id: old.runId,
        phase_id: null,
        kind: 'plan',
        body_md: 'the plan',
        data: JSON.stringify({ confidence: 'high', steps: [] }),
      })
      .execute()
    const act = (action: string, payload?: object) =>
      app.inject({
        method: 'POST',
        url: `/api/tasks/${old.taskId}/actions/${action}`,
        ...(payload === undefined ? {} : { payload }),
      })
    expect((await act('cancel')).statusCode).toBe(200)
    expect((await act('rerun', { plan: 'keep' })).statusCode).toBe(200)

    const start = await claimRun('B')
    expect(start).toMatchObject({ kind: 'start' })
    expect(start.run.id).not.toBe(old.runId)
    expect(
      await db().selectFrom('artifacts').selectAll().where('run_id', '=', start.run.id).execute(),
    ).toMatchObject([{ kind: 'plan', body_md: 'the plan', copied_from_run: 1 }])
    expect(await claimRun('B')).toBeNull()
    expect(await claimRun('A')).toMatchObject({ kind: 'cleanup', run: { id: old.runId } })
  })
})

/** A help run of the task, which a card's decision help hangs on. */
async function helpRun(taskId: string): Promise<string> {
  const row = await db()
    .insertInto('runs')
    .values({ task_id: taskId, kind: 'help', number: 9, status: 'queued' })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

async function questionHelp(holder: string | null) {
  const asked = await run({ holder, status: 'paused', state: 'needs_approval' })
  return seedHelp(asked.runId, { status: 'queued', approvalId: await seedApproval(asked.runId) })
}

async function blockedHelp(holder: string | null) {
  const blocked = await run({ holder, status: 'blocked', state: 'blocked' })
  return seedHelp(await helpRun(blocked.taskId), {
    status: 'queued',
    subject: {
      run_id: blocked.runId,
      task_state: 'blocked',
      block: 'runner_lost',
    },
  })
}

async function ownCheckoutHelp() {
  const card = await run({ holder: 'A', status: 'succeeded', state: 'spec_review' })
  return seedHelp(await helpRun(card.taskId), { status: 'queued', subject: { spec_version: 1 } })
}

async function pullRequestHelp() {
  const reviewed = await run({ holder: 'A', status: 'succeeded', state: 'review' })
  await db()
    .updateTable('runs')
    .set({ branch: 'board/PAY-1-r1', pr_number: 7, pr_url: 'https://github.com/owner/pay/pull/7' })
    .where('id', '=', reviewed.runId)
    .execute()
  const id = await seedHelp(await helpRun(reviewed.taskId), {
    status: 'queued',
    subject: { pr_run_id: reviewed.runId },
  })
  await db()
    .updateTable('helps')
    .set({ decision: 'pull_request', mode: 'code_review' })
    .where('id', '=', id)
    .execute()
  return id
}

const helps: { name: string; seed: () => Promise<string>; heldByA: boolean }[] = [
  { name: 'a question on a run A holds', seed: () => questionHelp('A'), heldByA: true },
  { name: 'a decision on a blocked run A holds', seed: () => blockedHelp('A'), heldByA: true },
  { name: 'a decision with its own checkout', seed: ownCheckoutHelp, heldByA: false },
  { name: 'a pull request review of a run A holds', seed: pullRequestHelp, heldByA: false },
  { name: 'a question on a run nobody holds', seed: () => questionHelp(null), heldByA: false },
  {
    name: 'a decision on a blocked run nobody holds',
    seed: () => blockedHelp(null),
    heldByA: false,
  },
]

describe('helps on a local board', () => {
  it.each(helps)('routes $name (AC3)', async ({ seed, heldByA }) => {
    const id = await seed()
    if (heldByA) {
      expect(await claimHelp('B')).toBeNull()
      expect(
        await db().selectFrom('helps').select('status').where('id', '=', id).execute(),
      ).toEqual([{ status: 'queued' }])
      expect(await claimHelp('A')).toMatchObject({ id })
    } else expect(await claimHelp('B')).toMatchObject({ id })
  })

  it('does not let an older held help hold back a newer unheld one (AC3)', async () => {
    const asked = await run({ holder: 'A', status: 'paused', state: 'needs_approval' })
    await seedHelp(asked.runId, { status: 'queued', approvalId: await seedApproval(asked.runId) })
    const other = await seedQueuedRun(db(), { projectKey: 'SHOP', state: 'needs_approval' })
    await db()
      .updateTable('runs')
      .set({ status: 'paused', queued_at: null })
      .where('id', '=', other.runId)
      .execute()
    const newer = await seedHelp(other.runId, {
      status: 'queued',
      approvalId: await seedApproval(other.runId),
    })

    expect(await claimHelp('B')).toMatchObject({ id: newer })
  })
})
