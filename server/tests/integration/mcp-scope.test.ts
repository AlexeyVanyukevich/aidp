import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { registerBoardTools } from '../../src/modules/mcp/board-tools.js'
import { seedRunningRun, seedTask } from './fixtures.js'
import {
  addMember,
  builtinUserId,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
} from './helpers.js'
import { GOOD_DESCRIPTION } from './proposal-world.js'

beforeEach(resetDb)
afterAll(closeTestDb)
const db = () => getTestDb()

async function callerOf(
  run: { taskId: string; runId: string },
  authMode?: 'local' | 'hosted',
  helpId?: string,
) {
  const server = new McpServer({ name: 'board', version: '1.0.0' })
  registerBoardTools(server, {
    db: db(),
    runId: run.runId,
    taskId: run.taskId,
    clock: () => new Date(),
    ...(authMode === undefined ? {} : { authMode }),
    ...(helpId === undefined ? {} : { helpId }),
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(b)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const out = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean
      content: { text: string }[]
    }
    return { isError: out.isError === true, text: out.content[0]!.text }
  }
}

/** User A is in P (own project of the run) and Q; user B is in R. A started the run. */
async function world(startedBy: 'a' | 'builtin' | 'none' = 'a') {
  const a = await createUser('a@example.com')
  const b = await createUser('b@example.com')
  const p = await seedRunningRun(db(), { projectKey: 'PPP' })
  await db()
    .insertInto('project_members')
    .values({ project_id: p.projectId, user_id: a.id, role: 'owner' })
    .execute()
  const q = await createProject('QQQ', a.id)
  const r = await createProject('RRR', b.id)
  await seedTask(db(), p.projectId, { number: 2, title: 'P two' })
  await seedTask(db(), q, { number: 1, title: 'Q one' })
  await seedTask(db(), r, { number: 1, title: 'R one' })
  for (const target of [q, r])
    await db()
      .insertInto('project_links')
      .values({ project_id: p.projectId, linked_project_id: target, note: 'linked' })
      .execute()
  const starter = startedBy === 'a' ? a.id : startedBy === 'builtin' ? await builtinUserId() : null
  await db().updateTable('runs').set({ started_by: starter }).where('id', '=', p.runId).execute()
  return { p, a, b, q, r }
}

describe('the reading tools in hosted mode (AC25)', () => {
  it('show only the starter’s projects and answer another as unknown', async () => {
    const w = await world()
    const call = await callerOf(w.p, 'hosted')
    const projects = await call('list_projects')
    expect(JSON.parse(projects.text).map((x: { key: string }) => x.key)).toEqual(['PPP', 'QQQ'])

    expect((await call('list_tasks', { project: 'PPP' })).isError).toBe(false)
    expect((await call('read_task', { key: 'PPP-2' })).isError).toBe(false)

    const hidden = await call('list_tasks', { project: 'RRR' })
    const missing = await call('list_tasks', { project: 'NOPE' })
    expect(hidden.isError).toBe(true)
    expect(hidden.text).toContain('The valid project keys are: PPP, QQQ.')
    expect(hidden.text.replace('RRR', 'X')).toBe(missing.text.replace('NOPE', 'X'))

    const hiddenTask = await call('read_task', { key: 'RRR-1' })
    const missingTask = await call('read_task', { key: 'NOPE-1' })
    expect(hiddenTask.isError).toBe(true)
    expect(hiddenTask.text.replaceAll('RRR', 'X')).toBe(missingTask.text.replaceAll('NOPE', 'X'))
  })
})

describe('the reading tools with no scoped starter (AC26)', () => {
  it.each([
    ['the built-in user', 'builtin', 'hosted'],
    ['nobody', 'none', 'hosted'],
    ['a context with no authMode', 'a', undefined],
  ] as const)('read the whole board for %s', async (_name, who, mode) => {
    const w = await world(who)
    const call = await callerOf(w.p, mode)
    const projects = await call('list_projects')
    expect(JSON.parse(projects.text).map((x: { key: string }) => x.key)).toEqual([
      'PPP',
      'QQQ',
      'RRR',
    ])
    expect((await call('read_task', { key: 'RRR-1' })).isError).toBe(false)
  })
})

describe('propose_task in hosted mode (AC27)', () => {
  const propose = (call: Awaited<ReturnType<typeof callerOf>>, project: string) =>
    call('propose_task', {
      project,
      title: 'A finding',
      kind: 'finding',
      description_md: GOOD_DESCRIPTION,
      related: false,
    })

  it('offers the linked project the starter belongs to and not the other', async () => {
    const w = await world()
    const call = await callerOf(w.p, 'hosted')
    const refused = await propose(call, 'RRR')
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('Allowed: PPP, QQQ.')
    expect((await propose(call, 'QQQ')).isError).toBe(false)
  })

  it('offers every linked project when the starter is not scoped', async () => {
    const w = await world('builtin')
    const call = await callerOf(w.p, 'hosted')
    expect((await propose(call, 'RRR')).isError).toBe(false)
  })

  it('offers a project again once its starter joins it', async () => {
    const w = await world()
    await addMember(w.r, w.a.id)
    const call = await callerOf(w.p, 'hosted')
    expect((await propose(call, 'RRR')).isError).toBe(false)
  })
})

describe('a plan review in hosted mode', () => {
  /** A running plan review on the run A started, which waits on a plan request. */
  async function planReview(w: Awaited<ReturnType<typeof world>>) {
    const approval = await db()
      .insertInto('approval_requests')
      .values({
        run_id: w.p.runId,
        kind: 'plan',
        question: 'Approve?',
        options: '[]',
        context_md: 'The plan',
        status: 'open',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const help = await db()
      .insertInto('helps')
      .values({
        run_id: w.p.runId,
        approval_id: approval.id,
        decision: 'question',
        mode: 'review_plan',
        status: 'running',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return callerOf(w.p, 'hosted', help.id)
  }

  const rows: { project: string; saved: boolean }[] = [
    { project: 'RRR', saved: false },
    { project: 'QQQ', saved: true },
  ]

  it.each(rows)('an outside finding for $project is saved: $saved', async ({ project, saved }) => {
    const call = await planReview(await world())
    const result = await call('save_help_result', {
      findings: [
        {
          kind: 'risk',
          title: 'Elsewhere',
          text: '**Where:** a\n**Found:** b\n**Problem:** c\n**Impact:** d',
          destination: 'outside',
          evidence: 'plan:1',
          project,
        },
      ],
      unsure: 'u',
    })
    expect(result.isError).toBe(!saved)
    if (!saved) expect(result.text).toContain('findings: not offered')
  })
})
