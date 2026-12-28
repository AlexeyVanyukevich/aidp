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
import { Sweeper } from '../../src/modules/runs/sweeper.js'
import type { TaskState } from '../../src/shared/vocabulary.js'

let app: FastifyInstance
const start = new Date('2026-10-20T10:00:00Z')
let now = start

beforeAll(async () => {
  app = await buildTestApp({ clock: () => now })
})
beforeEach(async () => {
  await resetDb()
  now = start
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const db = () => getTestDb()

const seen = (runnerId: string, agoMs: number) =>
  db()
    .insertInto('runner_sightings')
    .values({ runner_id: runnerId, last_seen_at: new Date(now.getTime() - agoMs) })
    .execute()

interface Seeded {
  holder: string | null
  status?: 'queued' | 'paused' | 'blocked' | 'cancelled' | 'succeeded'
  state?: TaskState
  pending?: 'resume' | 'cleanup'
}

/** A task's delivery run; by default a queued resume. */
async function run({ holder, status = 'queued', state = 'running', pending }: Seeded) {
  const seeded = await seedQueuedRun(db(), { state })
  await db()
    .updateTable('runs')
    .set({
      status,
      runner_id: holder,
      pending: pending ?? null,
      queued_at: status === 'queued' || pending !== undefined ? now : null,
    })
    .where('id', '=', seeded.runId)
    .execute()
  return seeded
}

async function otherRun(taskId: string, kind: 'help' | 'title') {
  const row = await db()
    .insertInto('runs')
    .values({ task_id: taskId, kind, number: 9, status: 'queued', queued_at: now })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

async function question(taskRun: { runId: string }) {
  await seedHelp(taskRun.runId, {
    status: 'queued',
    approvalId: await seedApproval(taskRun.runId),
  })
}

const offline = (name: string) => ({ reason: 'holder_offline', email: null, name })

const rows: { name: string; expected: unknown; seed: () => Promise<string> }[] = [
  {
    name: 'a: a resume whose holder was sighted 91 seconds ago',
    expected: offline('A'),
    seed: async () => {
      await seen('A', 91_000)
      return (await run({ holder: 'A', pending: 'resume' })).taskId
    },
  },
  {
    name: 'b: a resume whose holder was never sighted',
    expected: offline('A'),
    seed: async () => (await run({ holder: 'A', pending: 'resume' })).taskId,
  },
  {
    name: 'c: a resume whose holder was sighted 90 seconds ago',
    expected: null,
    seed: async () => {
      await seen('A', 90_000)
      return (await run({ holder: 'A', pending: 'resume' })).taskId
    },
  },
  {
    name: 'd: a queued run no runner holds',
    expected: null,
    seed: async () => (await run({ holder: null, state: 'ready' })).taskId,
  },
  {
    name: 'e: a queued cleanup of an unsighted holder',
    expected: null,
    seed: async () =>
      (await run({ holder: 'A', status: 'cancelled', state: 'failed', pending: 'cleanup' })).taskId,
  },
  {
    name: 'f: a question help on a run of an unsighted holder',
    expected: offline('A'),
    seed: async () => {
      const asked = await run({ holder: 'A', status: 'paused', state: 'needs_approval' })
      await question(asked)
      return asked.taskId
    },
  },
  {
    name: 'g: a decision help on a blocked run of an unsighted holder',
    expected: offline('A'),
    seed: async () => {
      const blocked = await run({ holder: 'A', status: 'blocked', state: 'blocked' })
      await seedHelp(await otherRun(blocked.taskId, 'help'), {
        status: 'queued',
        subject: { run_id: blocked.runId, task_state: 'blocked', block: 'runner_lost' },
      })
      return blocked.taskId
    },
  },
  {
    name: 'h: a help of another kind on a run of an unsighted holder',
    expected: null,
    seed: async () => {
      const card = await run({ holder: 'A', status: 'succeeded', state: 'spec_review' })
      await seedHelp(await otherRun(card.taskId, 'help'), {
        status: 'queued',
        subject: { spec_version: 1 },
      })
      return card.taskId
    },
  },
  {
    name: 'i: an unheld title run beside a question help of an unsighted holder',
    expected: offline('A'),
    seed: async () => {
      const asked = await run({ holder: 'A', status: 'paused', state: 'needs_approval' })
      await question(asked)
      await otherRun(asked.taskId, 'title')
      return asked.taskId
    },
  },
]

describe('why a card waits on a local board (AC7)', () => {
  it.each(rows)('answers row $name', async ({ seed, expected }) => {
    const taskId = await seed()
    const response = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}` })
    expect(response.json().runner_wait).toEqual(expected)
  })
})

/** The tasks `task.updated` is published for while `act` runs. */
async function updatedBy(act: () => Promise<unknown>): Promise<string[]> {
  const ids: string[] = []
  const stop = app.bus.subscribe((message) => {
    if (message.topic === 'task.updated') ids.push(message.taskId)
  })
  await act()
  // Notices arrive on the listening connection, after the answer.
  await new Promise((resolve) => setTimeout(resolve, 200))
  stop()
  return ids
}

describe('the card is told about its holder on a local board (AC8)', () => {
  const beat = () =>
    app.inject({
      method: 'POST',
      url: '/api/runner/heartbeat',
      headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
      payload: { runner_id: 'A', run_ids: [] },
    })

  it('when the holder is first heard from, and again after more than 90 seconds', async () => {
    const { taskId } = await run({ holder: 'A', pending: 'resume' })
    expect(await updatedBy(beat)).toEqual([taskId])
    expect(await updatedBy(beat)).toEqual([])
    now = new Date(start.getTime() + 91_000)
    expect(await updatedBy(beat)).toEqual([taskId])
  })

  const sweeps: { name: string; agoMs: number; told: boolean }[] = [
    { name: 'tells it, 91 seconds after the holder was heard from', agoMs: 91_000, told: true },
    { name: 'says nothing, 90 seconds after', agoMs: 90_000, told: false },
  ]
  it.each(sweeps)('on a sweep $name', async ({ agoMs, told }) => {
    const { taskId } = await run({ holder: 'A', pending: 'resume' })
    await seen('A', agoMs)
    const sweeper = new Sweeper(db(), () => now, 60_000, { warn: () => undefined })
    expect(await updatedBy(() => sweeper.tick())).toEqual(told ? [taskId] : [])
  })
})
