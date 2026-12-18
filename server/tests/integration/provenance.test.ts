import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  addMember,
  buildTestApp,
  builtinUserId,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { GOOD_SPEC, seedProject, seedQueuedRun, seedTask } from './fixtures.js'
import { propose, world as proposalWorld } from './proposal-world.js'

beforeEach(resetDb)
afterAll(closeTestDb)
const db = () => getTestDb()

interface Ctx {
  app: FastifyInstance
  cookie: string
  /** Makes the signed-in user a member of the project, as the mode needs. */
  join: (projectId: string) => Promise<void>
}

interface Path {
  name: string
  /** Sets up, sends the request, and returns the table and the row filter to read the result. */
  run: (ctx: Ctx) => Promise<{ table: 'tasks' | 'runs'; where: [string, string][] }>
}

const post = (ctx: Ctx, url: string, payload: object = {}) =>
  ctx.app.inject({ method: 'POST', url, headers: { cookie: ctx.cookie }, payload })

const TEXT = '**Where:** a.ts\n**Found:** today\n**Problem:** p\n**Impact:** i'

const PATHS: Path[] = [
  {
    name: 'a task created through the API',
    async run(ctx) {
      const project = await seedProject(db(), { key: 'PAY' })
      await ctx.join(project.id)
      expect((await post(ctx, '/api/projects/PAY/tasks', { title: 'New one' })).statusCode).toBe(
        201,
      )
      return { table: 'tasks', where: [['title', 'New one']] }
    },
  },
  {
    name: 'an outside finding filed from a help',
    async run(ctx) {
      const own = await seedProject(db(), { key: 'AIDP' })
      const chr = await seedProject(db(), { key: 'CHR' })
      await ctx.join(own.id)
      await ctx.join(chr.id)
      await db()
        .insertInto('project_links')
        .values({ project_id: own.id, linked_project_id: chr.id, note: 'n' })
        .execute()
      const { taskId, runId } = await seedQueuedRun(db(), {
        state: 'spec_review',
        projectId: own.id,
        number: 12,
      })
      await db().deleteFrom('runs').where('id', '=', runId).execute()
      const helpRun = await db()
        .insertInto('runs')
        .values({ task_id: taskId, kind: 'help', number: 1, status: 'succeeded' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const help = await db()
        .insertInto('helps')
        .values({
          run_id: helpRun.id,
          decision: 'spec_review',
          mode: 'review',
          status: 'succeeded',
          subject: JSON.stringify({ spec_version: 1 }),
          result: JSON.stringify({
            mode: 'review',
            verdict: 'ready',
            blockers: 0,
            findings: [
              {
                kind: 'risk',
                text: TEXT,
                destination: 'outside',
                evidence: 'a.ts:1',
                title: 'Outside one',
                project: 'CHR',
              },
            ],
            unsure: 'u',
            next_step: 'approve',
            reasoning: 'r',
          }),
          created_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const response = await post(ctx, `/api/tasks/${taskId}/helps/${help.id}/findings/0/file`)
      expect(response.statusCode).toBe(200)
      return { table: 'tasks', where: [['title', 'Outside one']] }
    },
  },
  {
    name: 'a proposal settled',
    async run(ctx) {
      const w = await proposalWorld()
      await ctx.join(w.projectId)
      expect((await propose(w, { title: 'Filed from a proposal' })).isError).toBe(false)
      const row = await db()
        .selectFrom('proposals')
        .select('id')
        .where('run_id', '=', w.runId)
        .executeTakeFirstOrThrow()
      const response = await post(ctx, `/api/tasks/${w.taskId}/proposals/${row.id}/settle`, {
        variant: 'file',
      })
      expect(response.statusCode).toBe(200)
      return { table: 'tasks', where: [['title', 'Filed from a proposal']] }
    },
  },
  {
    name: 'a draft run',
    async run(ctx) {
      const project = await seedProject(db(), { key: 'PAY' })
      await ctx.join(project.id)
      const task = await seedTask(db(), project.id, { state: 'backlog' })
      await db()
        .updateTable('tasks')
        .set({ description_md: 'Do the thing' })
        .where('id', '=', task.id)
        .execute()
      expect((await post(ctx, `/api/tasks/${task.id}/actions/draft-spec`)).statusCode).toBe(200)
      return { table: 'runs', where: [['task_id', task.id]] }
    },
  },
  {
    name: 'a delivery run from an approved spec',
    async run(ctx) {
      const project = await seedProject(db(), { key: 'PAY' })
      await ctx.join(project.id)
      const task = await seedTask(db(), project.id, { state: 'spec_review' })
      const spec = await db()
        .insertInto('specs')
        .values({
          task_id: task.id,
          version: 1,
          body_md: GOOD_SPEC,
          status: 'draft',
          criteria: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      expect((await post(ctx, `/api/specs/${spec.id}/approve`)).statusCode).toBe(200)
      return { table: 'runs', where: [['task_id', task.id]] }
    },
  },
  {
    name: 'a rerun',
    async run(ctx) {
      const seeded = await seedQueuedRun(db(), { state: 'failed', projectKey: 'PAY' })
      await ctx.join(seeded.projectId)
      await db().deleteFrom('runs').where('id', '=', seeded.runId).execute()
      const response = await post(ctx, `/api/tasks/${seeded.taskId}/actions/rerun`, {})
      expect(response.statusCode).toBe(200)
      return { table: 'runs', where: [['task_id', seeded.taskId]] }
    },
  },
  {
    name: 'a help run',
    async run(ctx) {
      const project = await seedProject(db(), { key: 'PAY' })
      await ctx.join(project.id)
      const task = await seedTask(db(), project.id, { state: 'spec_review' })
      await db()
        .insertInto('specs')
        .values({
          task_id: task.id,
          version: 1,
          body_md: GOOD_SPEC,
          status: 'draft',
          criteria: null,
        })
        .execute()
      const response = await post(ctx, `/api/tasks/${task.id}/helps`, {
        decision: 'spec_review',
        mode: 'review',
      })
      expect(response.statusCode).toBe(201)
      return { table: 'runs', where: [['task_id', task.id]] }
    },
  },
]

const MODES = ['hosted', 'local'] as const

describe.each(MODES)('provenance in %s mode (AC17)', (mode) => {
  it.each(PATHS)('records who made $name', async ({ run }) => {
    const user = await createUser('a@x.io')
    const app = await buildTestApp(mode === 'hosted' ? { config: { authMode: 'hosted' } } : {})
    const cookie = mode === 'hosted' ? await signIn(app, user.email) : ''
    const expected = mode === 'hosted' ? user.id : await builtinUserId()
    const join = (projectId: string) =>
      mode === 'hosted' ? addMember(projectId, user.id) : Promise.resolve()
    const { table, where } = await run({ app, cookie, join })
    const column = table === 'tasks' ? 'created_by' : 'started_by'
    let query = db()
      .selectFrom(table)
      .select(column as 'created_by')
      .$castTo<{ created_by: string | null }>()
    for (const [name, value] of where)
      query = (query as never as { where: (...a: string[]) => typeof query }).where(
        name,
        '=',
        value,
      )
    const rows = (await query.execute()) as unknown as Record<string, string | null>[]
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row[column]).toBe(expected)
    await app.close()
  })
})
