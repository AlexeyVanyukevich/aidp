import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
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
  seedHelp,
  seedRun,
  signIn,
} from './helpers.js'

let app: FastifyInstance
let local: FastifyInstance
const now = new Date('2026-10-20T10:00:00Z')

beforeAll(async () => {
  app = await buildTestApp({ config: { authMode: 'hosted' }, clock: () => now })
  local = await buildTestApp({ clock: () => now })
})
beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await app.close()
  await local.close()
  await closeTestDb()
})

const db = () => getTestDb()

/** A viewer V and another member O of one project. */
async function world() {
  const v = await createUser('v@x.io')
  const o = await createUser('o@x.io')
  const p = await createProject('PAY', v.id)
  await addMember(p, o.id)
  return { v, o, p, cookie: await signIn(app, v.email) }
}
type World = Awaited<ReturnType<typeof world>>

const queued = async (w: World, startedBy: string, extra: { runner_id?: string } = {}) =>
  (
    await seedRun(w.p, {
      kind: 'delivery',
      status: 'queued',
      started_by: startedBy,
      state: 'running',
      ...extra,
    })
  ).taskId!

const seen = (runnerId: string, agoMs = 0) =>
  db()
    .updateTable('runners')
    .set({ last_seen_at: new Date(now.getTime() - agoMs) })
    .where('id', '=', runnerId)
    .execute()

/** A queued help that makes a checkout of its own, asked by `asker` about the task. */
async function queuedHelp(w: World, asker: string, taskId: string) {
  const run = await seedRun(w.p, {
    kind: 'help',
    status: 'queued',
    started_by: asker,
    taskId,
    number: 9,
  })
  await seedHelp(run.runId, { status: 'queued' })
}

const waitOf = async (w: World, taskId: string, on = app) =>
  (
    await on.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: { cookie: w.cookie },
    })
  ).json().runner_wait as unknown

const cases: { name: string; expected: unknown; seed: (w: World) => Promise<string> }[] = [
  {
    name: 'the viewer started it',
    expected: { reason: 'none_connected', email: null },
    seed: (w) => queued(w, w.v.id),
  },
  {
    name: 'another member started it',
    expected: { reason: 'none_connected', email: 'o@x.io' },
    seed: (w) => queued(w, w.o.id),
  },
  {
    name: 'the viewer’s offline runner holds it',
    expected: { reason: 'holder_offline', email: null, name: 'L' },
    seed: async (w) => {
      const runner = await createRunner(w.v.id, { name: 'L' })
      await seen(runner.id, 91_000)
      const other = await createRunner(w.v.id, { name: 'D' })
      await seen(other.id)
      return queued(w, w.v.id, { runner_id: runner.id })
    },
  },
  {
    name: 'another’s offline runner holds it',
    expected: { reason: 'holder_offline', email: 'o@x.io', name: 'M' },
    seed: async (w) => {
      const runner = await createRunner(w.o.id, { name: 'M' })
      return queued(w, w.o.id, { runner_id: runner.id })
    },
  },
  {
    name: 'nobody started it',
    expected: { reason: 'no_starter' },
    seed: async (w) => {
      const taskId = await queued(w, w.v.id)
      await db().updateTable('runs').set({ started_by: null }).execute()
      return taskId
    },
  },
  {
    name: 'the built-in user started it',
    expected: { reason: 'no_starter' },
    seed: async (w) => queued(w, await builtinUserId()),
  },
  {
    name: 'an eligible runner is connected',
    expected: null,
    seed: async (w) => {
      const runner = await createRunner(w.v.id)
      await seen(runner.id, 90_000)
      return queued(w, w.v.id)
    },
  },
  {
    name: 'nothing is queued',
    expected: null,
    seed: async (w) =>
      (
        await seedRun(w.p, {
          kind: 'delivery',
          status: 'running',
          started_by: w.v.id,
          state: 'running',
        })
      ).taskId!,
  },
]

describe('why a card waits for a runner (AC35)', () => {
  it.each(cases)('says it when $name', async ({ seed, expected }) => {
    const w = await world()
    const taskId = await seed(w)
    expect(await waitOf(w, taskId)).toEqual(expected)
  })

  it('does not count a connected runner that serves another project only', async () => {
    const w = await world()
    const elsewhere = await createProject('WEB', w.v.id)
    const runner = await createRunner(w.v.id, { projects: [elsewhere] })
    await seen(runner.id)
    const taskId = await queued(w, w.v.id)
    expect(await waitOf(w, taskId)).toEqual({ reason: 'none_connected', email: null })
  })

  it('lets the delivery run decide, then the title run', async () => {
    const w = await world()
    const taskId = await queued(w, w.v.id)
    await seedRun(w.p, {
      kind: 'title',
      status: 'queued',
      started_by: w.o.id,
      taskId,
      number: 3,
    })
    await queuedHelp(w, w.o.id, taskId)
    expect(await waitOf(w, taskId)).toEqual({ reason: 'none_connected', email: null })

    const second = (
      await seedRun(w.p, { kind: 'title', status: 'queued', started_by: w.o.id, state: 'backlog' })
    ).taskId!
    await queuedHelp(w, w.v.id, second)
    expect(await waitOf(w, second)).toEqual({ reason: 'none_connected', email: 'o@x.io' })
  })

  it('says nothing on a local board', async () => {
    const w = await world()
    const taskId = await queued(w, w.v.id)
    expect(await waitOf(w, taskId, local)).toBeNull()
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

describe('the card is told when a runner changes (AC36)', () => {
  const beat = (auth: { authorization: string }) =>
    app.inject({
      method: 'POST',
      url: '/api/runner/heartbeat',
      headers: auth,
      payload: { runner_id: 'x', run_ids: [] },
    })

  it('when it connects, and not on its next request', async () => {
    const w = await world()
    const taskId = await queued(w, w.v.id)
    const runner = await createRunner(w.v.id)
    expect(await updatedBy(() => beat(runner.auth))).toEqual([taskId])
    expect(await updatedBy(() => beat(runner.auth))).toEqual([])
  })

  const changes: { name: string; method: 'DELETE' | 'PATCH'; payload?: object }[] = [
    { name: 'it is removed', method: 'DELETE' },
    { name: 'its projects change', method: 'PATCH', payload: { projects: ['PAY'] } },
  ]
  it.each(changes)('when $name', async ({ method, payload }) => {
    const w = await world()
    const taskId = await queued(w, w.v.id)
    const runner = await createRunner(w.v.id)
    const updated = await updatedBy(() =>
      app.inject({
        method,
        url: `/api/runners/${runner.id}`,
        headers: { cookie: w.cookie },
        ...(payload === undefined ? {} : { payload }),
      }),
    )
    expect(updated).toContain(taskId)
  })
})
