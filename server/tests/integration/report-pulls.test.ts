import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'
import { seedProject, seedTask } from './fixtures.js'
import type { TaskState } from '../../src/shared/vocabulary.js'

const apps: FastifyInstance[] = []
beforeEach(resetDb)
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})
afterAll(closeTestDb)

const MERGED_AT = '2026-02-03T04:05:06Z'
const CLOSED_AT = '2026-03-04T05:06:07Z'

type Stands = 'MERGED' | 'CLOSED' | 'OPEN' | 'unreadable'

/** GitHub as one path reaches it, answering by number and recording every number read. */
interface Way {
  name: string
  app: (standing: Map<number, Stands>, reads: number[]) => Promise<FastifyInstance>
}

const WAYS: Way[] = [
  {
    name: 'the token',
    app: (standing, reads) =>
      buildTestApp({
        credential: async () => 'ghp_test_token',
        githubFetch: async (url) => {
          const number = Number(url.split('/').at(-1))
          reads.push(number)
          const stands = standing.get(number)
          if (stands === 'unreadable')
            return new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 })
          return new Response(
            JSON.stringify({
              number,
              state: stands === 'OPEN' ? 'open' : 'closed',
              merged_at: stands === 'MERGED' ? MERGED_AT : null,
              closed_at: stands === 'OPEN' ? null : CLOSED_AT,
              head: { ref: 'b' },
            }),
          )
        },
      }),
  },
  {
    name: 'gh',
    app: (standing, reads) =>
      buildTestApp({
        gh: async (args) => {
          const number = Number(args[2])
          reads.push(number)
          const stands = standing.get(number)
          if (stands === 'unreadable') return { code: 1, stdout: '', stderr: 'HTTP 502' }
          return {
            code: 0,
            stdout: JSON.stringify({
              state: stands,
              mergedAt: stands === 'MERGED' ? MERGED_AT : null,
              closedAt: stands === 'OPEN' ? null : CLOSED_AT,
            }),
            stderr: '',
          }
        },
      }),
  },
]

async function started(way: Way, standing: Map<number, Stands>) {
  const reads: number[] = []
  const app = await way.app(standing, reads)
  apps.push(app)
  return { app, reads }
}

/** A task with one succeeded delivery run for each pull request number given. */
async function deliveries(
  projectId: string,
  number: number,
  state: TaskState,
  pulls: number[],
): Promise<void> {
  const db = getTestDb()
  const task = await seedTask(db, projectId, { state, number })
  for (const [index, pr] of pulls.entries())
    await db
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: 'delivery',
        number: index + 1,
        spec_version: 1,
        status: 'succeeded',
        pr_number: pr,
        ended_at: new Date('2026-01-01T00:00:00Z'),
      })
      .execute()
}

const stored = () =>
  getTestDb()
    .selectFrom('pull_results')
    .select(['pr_number', 'result', 'at'])
    .orderBy('pr_number')
    .execute()

describe('the background reading of pull requests', () => {
  it.each(WAYS)('reads each once and keeps the final ones, through $name (AC4)', async (way) => {
    const { id } = await seedProject(getTestDb())
    await deliveries(id, 1, 'review', [1, 1])
    await deliveries(id, 2, 'done', [2])
    await deliveries(id, 3, 'failed', [3])
    await deliveries(id, 4, 'backlog', [4])
    const { app, reads } = await started(
      way,
      new Map<number, Stands>([
        [1, 'MERGED'],
        [2, 'MERGED'],
        [3, 'CLOSED'],
        [4, 'OPEN'],
      ]),
    )

    await app.pullResults.pass()
    expect(reads.splice(0).sort()).toEqual([1, 2, 3, 4])
    expect(await stored()).toEqual([
      { pr_number: 1, result: 'merged', at: new Date(MERGED_AT) },
      { pr_number: 2, result: 'merged', at: new Date(MERGED_AT) },
      { pr_number: 3, result: 'closed', at: new Date(CLOSED_AT) },
    ])
    expect(app.pullResults.isOpen(id, 4)).toBe(true)

    await app.pullResults.pass()
    expect(reads).toEqual([4])
  })

  it.each(WAYS)(
    'goes on past a failed read and tries it again, through $name (AC5)',
    async (way) => {
      const { id } = await seedProject(getTestDb())
      await deliveries(id, 1, 'review', [1])
      await deliveries(id, 2, 'review', [2])
      const standing = new Map<number, Stands>([
        [1, 'unreadable'],
        [2, 'MERGED'],
      ])
      const { app, reads } = await started(way, standing)

      await app.pullResults.pass()
      expect(reads.splice(0).sort()).toEqual([1, 2])
      expect((await stored()).map((row) => row.pr_number)).toEqual([2])
      expect(app.pullResults.isOpen(id, 1)).toBe(false)

      standing.set(1, 'OPEN')
      await app.pullResults.pass()
      expect(reads.splice(0)).toEqual([1])
      expect(app.pullResults.isOpen(id, 1)).toBe(true)

      standing.set(1, 'unreadable')
      await app.pullResults.pass()
      expect(app.pullResults.isOpen(id, 1)).toBe(false)
    },
  )

  it('leaves the report to say which are unknown, reading nothing itself (AC5)', async () => {
    const { id } = await seedProject(getTestDb())
    await deliveries(id, 1, 'review', [1])
    await deliveries(id, 2, 'review', [2])
    const { app, reads } = await started(
      WAYS[1]!,
      new Map<number, Stands>([
        [1, 'unreadable'],
        [2, 'MERGED'],
      ]),
    )
    await app.pullResults.pass()
    reads.splice(0)

    const response = await app.inject({ method: 'GET', url: '/api/projects/PAY/report' })
    expect(response.statusCode).toBe(200)
    expect(response.json().pullRequestMergeRate).toEqual({ count: 1, of: 1, rate: 1, unknown: 1 })
    expect(reads).toEqual([])
  })

  it('never overlaps a pass in flight', async () => {
    const { id } = await seedProject(getTestDb())
    await deliveries(id, 1, 'review', [1])
    const { app, reads } = await started(WAYS[1]!, new Map<number, Stands>([[1, 'OPEN']]))

    await Promise.all([app.pullResults.pass(), app.pullResults.pass()])
    expect(reads).toEqual([1])
  })

  it('makes a pass as it starts, without waiting for the interval', async () => {
    const { id } = await seedProject(getTestDb())
    await deliveries(id, 1, 'review', [1])
    const { app } = await started(WAYS[1]!, new Map<number, Stands>([[1, 'MERGED']]))

    app.pullResults.start(3_600_000)
    await expect.poll(async () => (await stored()).length).toBe(1)
    app.pullResults.stop()
  })
})
