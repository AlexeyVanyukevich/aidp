import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardMessage } from '../../src/shared/bus.js'
import { seedQueuedRun } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'

const db = getTestDb
const BRANCH = 'board/PAY-1'
const PR_URL = 'https://github.com/owner/pay/pull/7'

interface Pull {
  number: number
  html_url: string
  state: string
  merged: boolean
  head: { ref: string; repo: { full_name: string } }
}
const pull = (over: { state?: string; merged?: boolean; ref?: string; repo?: string } = {}) => ({
  number: 7,
  html_url: PR_URL,
  state: over.state ?? 'open',
  merged: over.merged ?? false,
  head: { ref: over.ref ?? BRANCH, repo: { full_name: over.repo ?? 'owner/pay' } },
})

/** What the fake GitHub holds: pull request 7, or none. */
let held: Pull | null = pull()
/** The credential git holds, and whether GitHub refuses it. */
let token: string | null = 'ghp_test_token'
let refused = false
const asked: string[] = []

let app: FastifyInstance
const heard: BoardMessage[] = []
const logged: string[] = []
beforeAll(async () => {
  app = await buildTestApp({
    credential: async () => token,
    githubFetch: async (url) => {
      const path = url.replace('http://github.invalid/repos/owner/pay', '')
      asked.push(path)
      if (refused) return Response.json({ message: `Bad credentials ${token}` }, { status: 401 })
      if (path.startsWith('/pulls?')) {
        const open = held !== null && path.endsWith(encodeURIComponent(held.head.ref))
        return Response.json(open && held?.state === 'open' ? [held] : [])
      }
      if (path === '/pulls/7' && held !== null) return Response.json(held)
      return Response.json({ message: 'Not Found' }, { status: 404 })
    },
  })
  app.bus.subscribe((message) => heard.push(message))
  vi.spyOn(app.log, 'warn').mockImplementation((...args: unknown[]) => {
    logged.push(JSON.stringify(args))
  })
})
beforeEach(async () => {
  await resetDb()
  held = pull()
  token = 'ghp_test_token'
  refused = false
  logged.length = 0
  asked.length = 0
  heard.length = 0
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

/** A card in Review whose delivery run pushed a branch and opened no pull request. */
async function card(
  over: { state?: 'review' | 'ready'; branch?: string | null; prNumber?: number } = {},
) {
  const seeded = await seedQueuedRun(db(), { state: over.state ?? 'review' })
  await db()
    .updateTable('runs')
    .set({
      status: 'succeeded',
      branch: over.branch === undefined ? BRANCH : over.branch,
      pr_number: over.prNumber ?? null,
    })
    .where('id', '=', seeded.runId)
    .execute()
  return seeded
}

const attach = (taskId: string, payload?: object) =>
  app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/actions/attach-pull-request`,
    ...(payload === undefined ? {} : { payload }),
  })

const written = async (runId: string) => ({
  run: await db()
    .selectFrom('runs')
    .select(['pr_number', 'pr_url'])
    .where('id', '=', runId)
    .executeTakeFirstOrThrow(),
  artifacts: await db()
    .selectFrom('artifacts')
    .select(['kind', 'body_md', 'uri'])
    .where('run_id', '=', runId)
    .execute(),
})

describe('POST /api/tasks/:id/actions/attach-pull-request', () => {
  it.each([
    ['a number', { pull_request: 7 }],
    ['the URL of its repository', { pull_request: PR_URL }],
    ['the URL in another case', { pull_request: 'https://github.com/Owner/Pay/pull/7/' }],
    ['nothing, by the run’s branch', {}],
    ['no body at all', undefined],
  ])('attaches the pull request given %s', async (_, payload) => {
    const seeded = await card()

    const response = await attach(seeded.taskId, payload)

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ number: 7, url: PR_URL })
    expect(await written(seeded.runId)).toEqual({
      run: { pr_number: 7, pr_url: PR_URL },
      artifacts: [{ kind: 'pr', body_md: `[#7](${PR_URL})`, uri: PR_URL }],
    })
    await vi.waitFor(() =>
      expect(heard).toContainEqual({ topic: 'task.updated', taskId: seeded.taskId }),
    )
    const task = await app.inject({ method: 'GET', url: `/api/tasks/${seeded.taskId}` })
    expect(task.json()).toMatchObject({ state: 'review', has_pull_request: true })
  })

  it.each([
    { name: 'a card not in Review', card: { state: 'ready' as const } },
    { name: 'a run that already has a pull request', card: { prNumber: 3 } },
    { name: 'a run with no branch', card: { branch: null } },
  ])('is not offered for $name', async ({ card: over }) => {
    const seeded = await card(over)

    const response = await attach(seeded.taskId, { pull_request: 7 })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ details: { reason: 'not_offered' } })
    expect(asked).toEqual([])
    expect((await written(seeded.runId)).artifacts).toEqual([])
  })

  it.each([
    {
      name: 'a merged pull request',
      held: pull({ state: 'closed', merged: true }),
      body: { pull_request: 7 },
      status: 409,
      reason: 'not_open',
    },
    {
      name: 'a closed pull request',
      held: pull({ state: 'closed' }),
      body: { pull_request: 7 },
      status: 409,
      reason: 'not_open',
    },
    {
      name: 'a head on another branch',
      held: pull({ ref: 'other' }),
      body: { pull_request: 7 },
      status: 409,
      reason: 'other_branch',
    },
    {
      name: 'the same branch of a fork',
      held: pull({ repo: 'someone/pay' }),
      body: { pull_request: 7 },
      status: 409,
      reason: 'other_branch',
    },
    {
      name: 'a URL of another repository',
      held: pull(),
      body: { pull_request: 'https://github.com/owner/other/pull/7' },
      status: 400,
    },
    { name: 'text that is no URL', held: pull(), body: { pull_request: 'seven' }, status: 400 },
    { name: 'the number zero', held: pull(), body: { pull_request: 0 }, status: 400 },
    {
      name: 'an unknown field',
      held: pull(),
      body: { pull_request: 7, other: 1 },
      status: 400,
    },
    { name: 'a pull request there is none of', held: null, body: { pull_request: 7 }, status: 404 },
    { name: 'a branch with no open pull request', held: null, body: {}, status: 404 },
  ])('refuses $name, changing nothing', async ({ held: there, body, status, reason }) => {
    held = there
    const seeded = await card()

    const response = await attach(seeded.taskId, body)

    expect(response.statusCode).toBe(status)
    if (reason !== undefined) expect(response.json()).toMatchObject({ details: { reason } })
    expect(await written(seeded.runId)).toEqual({
      run: { pr_number: null, pr_url: null },
      artifacts: [],
    })
  })

  it.each([
    { name: 'finding, with a refused token', body: {}, held: 'ghp_bad', says: 'Bad credentials' },
    {
      name: 'a number, with a refused token',
      body: { pull_request: 7 },
      held: 'ghp_bad',
      says: 'Bad credentials',
    },
    { name: 'finding, with no token', body: {}, held: null, says: 'no GitHub token' },
    {
      name: 'a number, with no token',
      body: { pull_request: 7 },
      held: null,
      says: 'no GitHub token',
    },
  ])('is gh_failed, logged once, when GitHub cannot be asked: $name', async (row) => {
    token = row.held
    refused = true
    const seeded = await card()

    const response = await attach(seeded.taskId, row.body)

    expect(response.statusCode).toBe(502)
    expect(response.json()).toMatchObject({
      error: 'gh_failed',
      details: { stderr: expect.stringContaining(row.says) },
    })
    expect(logged).toEqual([expect.stringContaining(row.says)])
    expect(response.body + logged.join()).not.toContain('ghp_bad')
    expect(await written(seeded.runId)).toEqual({
      run: { pr_number: null, pr_url: null },
      artifacts: [],
    })
  })

  it('refuses a second attach', async () => {
    const seeded = await card()
    expect((await attach(seeded.taskId, {})).statusCode).toBe(200)

    const second = await attach(seeded.taskId, {})

    expect(second.statusCode).toBe(409)
    expect((await written(seeded.runId)).artifacts).toHaveLength(1)
  })
})
