import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { GOOD_SPEC, seedQueuedRun } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'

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
