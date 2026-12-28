import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { Transaction } from 'kysely'
import type { Database } from '../../src/db/schema.js'
import { lockProjectOfTask } from '../../src/modules/projects/project.repository.js'
import type { RepoInspector } from '../../src/modules/projects/repo-inspector.js'
import { queueDeliveryRun } from '../../src/modules/specs/spec.service.js'
import { seedQueuedRun } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'

// AC18: a change of a project's path and the making of a run for one of its tasks never pass
// each other, whichever starts first; and Prioritise never waits on the latter (the review's
// deadlock: it locks the project, then the tasks).

const inspector: RepoInspector = {
  inspect: async () => ({ isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] }),
  commandExists: async () => 'yes',
}

let app: FastifyInstance
beforeAll(async () => {
  app = await buildTestApp({ repoInspector: inspector })
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

/** Whether `promise` settled within `ms`. */
async function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ])
}

/** A transaction that does `work`, then stays open until `release` is called. */
function heldOpen(work: (trx: Transaction<Database>) => Promise<void>) {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  let ready: () => void = () => undefined
  const started = new Promise<void>((resolve) => (ready = resolve))
  const done = getTestDb()
    .transaction()
    .execute(async (trx) => {
      await work(trx)
      ready()
      await gate
    })
  return { started, done, release }
}

/** PAY with one task whose seeded run has ended, so nothing of PAY is in flight. */
async function quietProject(): Promise<{ projectId: string; taskId: string }> {
  const { projectId, taskId } = await seedQueuedRun(getTestDb(), { projectKey: 'PAY' })
  await getTestDb().updateTable('runs').set({ status: 'cancelled', queued_at: null }).execute()
  return { projectId, taskId }
}

const claim = async () =>
  (
    await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
  ).json().work

describe('a change of repo_path and a run being made', () => {
  it('AC18: a run queued while the change is open waits for it, and is claimed on the new path', async () => {
    const { projectId, taskId } = await quietProject()
    const change = heldOpen(async (trx) => {
      await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .forUpdate()
        .execute()
      await trx
        .updateTable('project_paths')
        .set({ repo_path: '/repos/moved' })
        .where('project_id', '=', projectId)
        .execute()
    })
    await change.started
    const queued = getTestDb()
      .transaction()
      .execute((trx) => queueDeliveryRun(trx, taskId, 1, new Date()))
    expect(await settles(queued, 500)).toBe(false)
    change.release()
    await change.done
    await queued
    expect((await claim()).run.project.repo_path).toBe('/repos/moved')
  })

  it('AC18: a change made while a run is being queued waits for it, then answers run_in_flight', async () => {
    const { taskId } = await quietProject()
    const queuing = heldOpen(async (trx) => {
      await queueDeliveryRun(trx, taskId, 1, new Date())
    })
    await queuing.started
    const change = app.inject({
      method: 'PATCH',
      url: '/api/projects/PAY',
      payload: { repo_path: '/repos/moved' },
    })
    expect(await settles(change, 500)).toBe(false)
    queuing.release()
    await queuing.done
    const response = await change
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ details: { reason: 'run_in_flight', task: 'PAY-1' } })
  })

  it('AC18: Prioritise does not wait on a run being made for one of the project’s tasks', async () => {
    const { taskId } = await quietProject()
    const making = heldOpen(async (trx) => {
      await lockProjectOfTask(trx, taskId)
    })
    await making.started
    const reorder = app.inject({
      method: 'POST',
      url: '/api/projects/PAY/tasks/reorder',
      payload: {},
    })
    try {
      expect(await settles(reorder, 2_000)).toBe(true)
      expect((await reorder).statusCode).toBe(200)
    } finally {
      making.release()
      await making.done
    }
  })
})
