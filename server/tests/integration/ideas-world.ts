import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerBoardTools } from '../../src/modules/mcp/board-tools.js'
import type { ProposalOutcome } from '../../src/shared/vocabulary.js'
import { seedProject } from './fixtures.js'
import { getTestDb } from './helpers.js'
import type { Call } from './proposal-world.js'

export { GOOD_DESCRIPTION, IMPROVEMENT_DESCRIPTION } from './proposal-world.js'

/** An MCP session on a run with no task: an ideas run's token, or an idea help's. */
export async function toolsForProject(
  runId: string,
  projectId: string,
  options: { helpId?: string; clock?: () => Date } = {},
): Promise<Call> {
  const server = new McpServer({ name: 'board', version: '1.0.0' })
  registerBoardTools(server, {
    db: getTestDb(),
    runId,
    taskId: null,
    projectId,
    ...(options.helpId === undefined ? {} : { helpId: options.helpId }),
    clock: options.clock ?? (() => new Date()),
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(b)
  return async (name, args = {}) => {
    try {
      const out = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean
        content: { text: string }[]
      }
      return { isError: out.isError === true, text: out.content[0]!.text }
    } catch (error) {
      return { isError: true, text: String(error) }
    }
  }
}

/** The names of the tools a session on the run lists. */
export async function toolNames(runId: string, projectId: string, helpId?: string) {
  const server = new McpServer({ name: 'board', version: '1.0.0' })
  registerBoardTools(server, {
    db: getTestDb(),
    runId,
    taskId: null,
    projectId,
    ...(helpId === undefined ? {} : { helpId }),
    clock: () => new Date(),
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(b)
  return (await client.listTools()).tools.map((tool) => tool.name).sort()
}

type Status = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** A project ASK linking to LNK, with an ideas run of it in the status given, and its phase. */
export async function ideasWorld(
  options: { status?: Status; number?: number; note?: string | null; phase?: boolean } = {},
) {
  const db = getTestDb()
  const project = await seedProject(db, { key: 'ASK' })
  const linked = await seedProject(db, { key: 'LNK' })
  const other = await seedProject(db, { key: 'OTH' })
  await db
    .insertInto('project_links')
    .values({ project_id: project.id, linked_project_id: linked.id, note: 'linked' })
    .execute()
  const run = await addIdeasRun(project.id, options)
  return { project, linked, other, ...run, call: await toolsForProject(run.runId, project.id) }
}

export type IdeasWorld = Awaited<ReturnType<typeof ideasWorld>>

/** One more ideas run of the project, with a running ideas phase when `phase` is not false. */
export async function addIdeasRun(
  projectId: string,
  options: { status?: Status; number?: number; note?: string | null; phase?: boolean } = {},
) {
  const db = getTestDb()
  const status = options.status ?? 'running'
  const now = new Date()
  const run = await db
    .insertInto('runs')
    .values({
      task_id: null,
      project_id: projectId,
      kind: 'ideas',
      number: options.number ?? 1,
      status,
      ideas_note: options.note ?? null,
      queued_at: status === 'queued' ? now : null,
      runner_id: status === 'running' ? 'r1' : null,
      started_at: status === 'queued' ? null : now,
      last_heartbeat_at: status === 'running' ? now : null,
      ended_at: ['succeeded', 'failed', 'cancelled'].includes(status) ? now : null,
      current_phase: status === 'running' ? 'ideas' : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  let phaseId: string | null = null
  if (options.phase !== false && status !== 'queued') {
    phaseId = crypto.randomUUID()
    await db
      .insertInto('phases')
      .values({
        id: phaseId,
        run_id: run.id,
        name: 'ideas',
        attempt: 1,
        agent: 'ideas',
        model: 'sonnet',
        status: status === 'running' ? 'running' : 'succeeded',
        session_id: null,
        summary_md: null,
        reported_cost: null,
        started_at: now,
        ended_at: status === 'running' ? null : now,
      })
      .execute()
  }
  return { runId: run.id, phaseId }
}

/** An idea written straight into the table, for a test that reads or settles it. */
export async function seedIdea(
  w: { project: { id: string }; runId: string; phaseId: string | null },
  options: {
    title?: string
    number?: number
    kind?: 'finding' | 'improvement'
    outcome?: ProposalOutcome | null
    target?: string
    filedTaskId?: string
  } = {},
): Promise<string> {
  const db = getTestDb()
  const outcome = options.outcome ?? null
  const row = await db
    .insertInto('proposals')
    .values({
      run_id: w.runId,
      phase_id: w.phaseId,
      task_id: null,
      project_id: options.target ?? w.project.id,
      number: options.number ?? 1,
      title: options.title ?? 'Cache the plan',
      description_md:
        options.kind === 'finding'
          ? '**Where:** x\n**Found:** y\n**Problem:** z\n**Impact:** i'
          : '**Where:** x\n**Found:** y\n**Idea:** z\n**Benefit:** b',
      kind: options.kind ?? 'improvement',
      related: false,
      bearing_md: 'it came up while reading',
      outcome,
      filed_task_id: options.filedTaskId ?? null,
      settled_at: outcome === null ? null : new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}
