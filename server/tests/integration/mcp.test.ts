import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { LIMITS } from '../../src/modules/approvals/approval-rules.js'
import {
  CANNOT_RUN_NOTICE,
  CODE_FRAME,
  TYPEERROR_NOTICE,
} from '../../src/modules/mcp/build-report.js'
import { renderPlan } from '../../src/modules/mcp/plan-check.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerBoardTools } from '../../src/modules/mcp/board-tools.js'
import {
  GOOD_SPEC,
  seedProject,
  seedQueuedRun,
  seedRunningRun,
  seedTask,
  seedTitleRun,
} from './fixtures.js'

let app: FastifyInstance
let base: string

beforeAll(async () => {
  app = await buildTestApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://127.0.0.1:${address.port}`
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

const auth = { authorization: `Bearer ${TEST_RUNNER_KEY}` }

/** A claimed run with a running Plan phase, and an MCP client holding its token. */
async function session() {
  const seeded = await seedQueuedRun(getTestDb())
  await app.inject({
    method: 'POST',
    url: '/api/runner/claim',
    headers: auth,
    payload: { runner_id: 'r1' },
  })
  const token = (
    await app.inject({
      method: 'POST',
      url: `/api/runner/runs/${seeded.runId}/tokens`,
      headers: auth,
    })
  ).json().token as string
  const phaseId = crypto.randomUUID()
  await getTestDb()
    .insertInto('phases')
    .values({
      id: phaseId,
      run_id: seeded.runId,
      name: 'plan',
      attempt: 1,
      agent: 'planner',
      model: 'm',
      status: 'running',
      started_at: new Date(),
    })
    .execute()
  const client = new Client({ name: 'test', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  // As in mcp.routes.ts: the SDK's class and interface disagree under exactOptionalPropertyTypes.
  await client.connect(transport as Transport)
  return { ...seeded, phaseId, client }
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as { type: string; text: string }[]).map((c) => c.text).join('\n')

const PLAN = {
  summary: 'One step',
  confidence: 'high',
  steps: [{ title: 'Backoff', requirements: ['R1'], files: ['src/retry.ts'] }],
  checks: [{ criterion: 'AC1', how: 'unit test' }],
}

describe('the board MCP server', () => {
  it('refuses a request without a run token', async () => {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(response.status).toBe(401)
  })

  it('offers the eighteen tools', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_prototype',
      'get_spec',
      'get_task',
      'list_projects',
      'list_proposals',
      'list_tasks',
      'log_step',
      'propose_task',
      'read_task',
      'request_approval',
      'save_build_report',
      'save_plan',
      'save_prototype',
      'save_report',
      'save_spec',
      'save_suggestion',
      'stop_build',
      'suggest_title',
    ])
  })

  it('reads the task and its frozen spec', async () => {
    const { client } = await session()
    expect(
      JSON.parse(text(await client.callTool({ name: 'get_task', arguments: {} }))),
    ).toMatchObject({ key: 'PAY-1', title: 'Retry webhooks' })
    expect(
      JSON.parse(text(await client.callTool({ name: 'get_spec', arguments: {} }))),
    ).toMatchObject({ version: 1, requirements: ['R1'], criteria: [{ id: 'AC1' }] })
  })

  it('does not hand the approval note to get_spec in a delivery run', async () => {
    const { client, taskId } = await session()
    await getTestDb()
      .updateTable('specs')
      .set({ approval_note: 'avoid the fake clock' })
      .where('task_id', '=', taskId)
      .execute()
    const spec = JSON.parse(text(await client.callTool({ name: 'get_spec', arguments: {} })))
    expect(spec).not.toHaveProperty('approval_note')
    expect(text(await client.callTool({ name: 'get_spec', arguments: {} }))).not.toContain(
      'fake clock',
    )
  })

  it('saves a plan that checks out, on the running phase', async () => {
    const { client, runId, phaseId } = await session()
    const result = await client.callTool({ name: 'save_plan', arguments: PLAN })
    expect(result.isError).toBeFalsy()
    const artifact = await getTestDb()
      .selectFrom('artifacts')
      .selectAll()
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(artifact).toMatchObject({ kind: 'plan', phase_id: phaseId, data: PLAN })
  })

  it('refuses a plan that leaves a criterion unchecked, saying which', async () => {
    const { client, runId } = await session()
    const result = await client.callTool({ name: 'save_plan', arguments: { ...PLAN, checks: [] } })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('criterion_without_check AC1')
    expect(
      await getTestDb().selectFrom('artifacts').select('id').where('run_id', '=', runId).execute(),
    ).toEqual([])
  })

  /** The plan, its one check padded so that its rendered Markdown is `length` characters long. */
  const planOfLength = (length: number, confidence: 'high' | 'medium' = 'high') => {
    const base = { ...PLAN, confidence }
    const bare = renderPlan({ ...base, checks: [{ criterion: 'AC1', how: 'x' }] } as never).length
    return { ...base, checks: [{ criterion: 'AC1', how: 'x'.repeat(length - bare + 1) }] }
  }

  it('gives the filing test in the propose_task description', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'propose_task')?.description ?? ''
    expect(description).toContain('it does harm now, and you can show it')
    expect(description).toContain('leaving it costs more over a month than one run to fix it')
  })

  it('describes the improvement kind in the propose_task description', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'propose_task')?.description ?? ''
    for (const part of [
      '`kind`',
      'finding',
      'improvement',
      '**Idea:**',
      '**Benefit:**',
      '**Problem:**',
      '**Impact:**',
      'improvement test',
      'always unrelated',
    ])
      expect(description).toContain(part)
  })

  it('offers platforms as an optional argument of propose_task and names its values', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'propose_task')
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain('platforms')
    expect(tool?.inputSchema.required ?? []).not.toContain('platforms')
    for (const part of ['`platforms`', 'windows', 'macos', 'ubuntu'])
      expect(tool?.description).toContain(part)
  })

  it('lists the plan length limit in the save_plan description', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    expect(tools.find((t) => t.name === 'save_plan')?.description).toContain('20,000')
  })

  it.each(['high', 'medium'] as const)(
    'refuses a plan too long to render at the gate, with %s confidence',
    async (confidence) => {
      const { client, runId } = await session()
      const plan = planOfLength(LIMITS.planContext + 1, confidence)
      const result = await client.callTool({ name: 'save_plan', arguments: plan })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(String(LIMITS.planContext + 1))
      expect(text(result)).toContain(String(LIMITS.planContext))
      expect(
        await getTestDb()
          .selectFrom('artifacts')
          .select('id')
          .where('run_id', '=', runId)
          .execute(),
      ).toEqual([])
    },
  )

  it('counts the escaped text of a check against the limit', async () => {
    const { client, runId } = await session()
    const plan = planOfLength(LIMITS.planContext)
    const piped = {
      ...plan,
      checks: [{ criterion: 'AC1', how: `${plan.checks[0]?.how.slice(1)}|` }],
    }
    const result = await client.callTool({ name: 'save_plan', arguments: piped })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(String(LIMITS.planContext + 1))
    expect(
      await getTestDb().selectFrom('artifacts').select('id').where('run_id', '=', runId).execute(),
    ).toEqual([])
  })

  it('saves a plan whose rendered text is exactly the limit', async () => {
    const { client, runId } = await session()
    const plan = planOfLength(LIMITS.planContext)
    expect(renderPlan(plan as never).length).toBe(LIMITS.planContext)
    const result = await client.callTool({ name: 'save_plan', arguments: plan })
    expect(text(result)).toBe('Plan saved.')
    expect(
      await getTestDb().selectFrom('artifacts').select('id').where('run_id', '=', runId).execute(),
    ).toHaveLength(1)
  })

  it('saves a verify report with a verdict on every criterion', async () => {
    const { client, runId } = await session()
    const report = {
      summary: 'Passed',
      criteria: [{ id: 'AC1', status: 'pass', evidence: 'test passes' }],
    }
    expect((await client.callTool({ name: 'save_report', arguments: report })).isError).toBeFalsy()
    const artifact = await getTestDb()
      .selectFrom('artifacts')
      .selectAll()
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(artifact).toMatchObject({ kind: 'verify_report', data: report })
  })

  describe('save_report on a run with an approval note', () => {
    const NOTE = 'Correct README.md:51, not only add a sentence.'
    const withNote = async () => {
      const s = await session()
      await getTestDb()
        .updateTable('specs')
        .set({ approval_note: NOTE })
        .where('task_id', '=', s.taskId)
        .execute()
      return s
    }
    const criteria = [{ id: 'AC1', status: 'pass', evidence: 'x' }]
    const stored = (runId: string, kind: 'verify_report') =>
      getTestDb()
        .selectFrom('artifacts')
        .selectAll()
        .where('run_id', '=', runId)
        .where('kind', '=', kind)
        .execute()

    it('refuses a report with no approval entry, and saves nothing', async () => {
      const { client, runId } = await withNote()
      const result = await client.callTool({
        name: 'save_report',
        arguments: { summary: 's', criteria },
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('- missing_note approval')
      expect(await stored(runId, 'verify_report')).toEqual([])
    })

    it('stores a report whose notes quote the note in the artifact’s data', async () => {
      const { client, runId } = await withNote()
      const notes = [
        { note: 'approval', point: 'Correct README.md:51', status: 'kept', evidence: 'changed' },
      ]
      const result = await client.callTool({
        name: 'save_report',
        arguments: { summary: 's', criteria, notes },
      })
      expect(result.isError).toBeFalsy()
      const [saved] = await stored(runId, 'verify_report')
      expect((saved?.data as { notes: unknown }).notes).toEqual(notes)
      expect(saved?.body_md).toContain('| approval | Correct README.md:51 | ✔ kept | changed |')
    })
  })

  it('lists the owner verdict in the save_report description', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'save_report')?.description ?? ''
    expect(description).toContain('owner')
    expect(description).toContain('fail when you can see the work is wrong')
    expect(description).toContain('never gets pass')
    expect(description).toContain('not checkable in a run:')
  })

  it('reads a stored criterion without an owner field as not an owner check', async () => {
    const { client } = await session()
    const report = { summary: 's', criteria: [{ id: 'AC1', status: 'owner', evidence: 'x' }] }
    const result = await client.callTool({ name: 'save_report', arguments: report })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('- owner_on_unmarked_criterion AC1')
  })

  it.each([
    ['pass', 'owner', 'x', undefined],
    ['fail', 'owner', 'x', undefined],
    ['pass', 'fail', 'x', undefined],
    ['fail', 'fail', 'x', undefined],
    ['owner', 'owner', 'x', '- owner_on_unmarked_criterion AC1'],
    ['owner', 'owner', 'not checkable in a run: needs a device', undefined],
    ['pass', 'pass', 'x', '- pass_on_owner_check AC2'],
  ] as const)('save_report with AC1 %s, AC2 %s, evidence %s', async (a, b, evidence, refusal) => {
    const { client, runId, taskId } = await session()
    await getTestDb()
      .updateTable('specs')
      .set({
        criteria: JSON.stringify([
          { id: 'AC1', requirements: ['R1'], text: 'a', owner: false },
          { id: 'AC2', requirements: ['R1'], text: 'b', owner: true },
        ]),
      })
      .where('task_id', '=', taskId)
      .execute()
    const report = {
      summary: 's',
      criteria: [
        { id: 'AC1', status: a, evidence },
        { id: 'AC2', status: b, evidence: 'x' },
      ],
    }
    const result = await client.callTool({ name: 'save_report', arguments: report })
    const saved = await getTestDb()
      .selectFrom('artifacts')
      .select('id')
      .where('run_id', '=', runId)
      .execute()
    if (refusal === undefined) {
      expect(result.isError).toBeFalsy()
      expect(saved).toHaveLength(1)
    } else {
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(refusal)
      expect(saved).toEqual([])
    }
  })

  it('logs a declared step as a message event of the phase agent', async () => {
    const { client, runId, phaseId } = await session()
    await client.callTool({
      name: 'log_step',
      arguments: { summary: 'Read the retry module', confidence: 'medium' },
    })
    const event = await getTestDb()
      .selectFrom('events')
      .selectAll()
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(event).toMatchObject({
      type: 'message',
      phase_id: phaseId,
      agent: 'planner',
      payload: { declared: true, summary: 'Read the retry module', confidence: 'medium' },
    })
  })
})

describe('withdrawn criteria', () => {
  const ANSWER = 'Drop AC2: the file is gone.'
  const WITHDRAWING = {
    summary: 'One step',
    confidence: 'medium',
    steps: [{ title: 'Backoff', requirements: ['R1'], files: ['src/retry.ts'] }],
    checks: [{ criterion: 'AC1', how: 'unit test' }],
    withdrawn: [{ criterion: 'AC2', answer: ANSWER }],
  }
  const stored = (runId: string, kind: 'plan' | 'verify_report') =>
    getTestDb()
      .selectFrom('artifacts')
      .selectAll()
      .where('run_id', '=', runId)
      .where('kind', '=', kind)
      .execute()

  /** A session whose spec has AC1 and AC2. */
  async function twoCriteria() {
    const seeded = await session()
    await getTestDb()
      .updateTable('specs')
      .set({
        criteria: JSON.stringify([
          { id: 'AC1', requirements: ['R1'], text: 'a' },
          { id: 'AC2', requirements: ['R1'], text: 'b' },
        ]),
      })
      .where('task_id', '=', seeded.taskId)
      .execute()
    return seeded
  }
  const gate = (runId: string, answer: { text?: string; option_id?: string }, contextMd = 'plan') =>
    getTestDb()
      .insertInto('approval_requests')
      .values({
        run_id: runId,
        kind: 'plan',
        question: 'Approve?',
        options: '[]',
        context_md: contextMd,
        status: 'answered',
        answer: JSON.stringify(answer),
        answered_at: new Date(),
      })
      .execute()
  const REPORT = {
    summary: 's',
    criteria: [
      { id: 'AC1', status: 'pass', evidence: 'x' },
      { id: 'AC2', status: 'withdrawn', evidence: 'the owner’s answer drops it' },
    ],
  }

  it('saves a plan that withdraws a criterion the owner dropped, and a plan without the list', async () => {
    const { client, runId } = await twoCriteria()
    await gate(runId, { text: ANSWER })
    expect(
      (await client.callTool({ name: 'save_plan', arguments: WITHDRAWING })).isError,
    ).toBeFalsy()
    const both = {
      ...WITHDRAWING,
      withdrawn: undefined,
      checks: [
        { criterion: 'AC1', how: 'a' },
        { criterion: 'AC2', how: 'b' },
      ],
    }
    expect((await client.callTool({ name: 'save_plan', arguments: both })).isError).toBeFalsy()
    const plans = await stored(runId, 'plan')
    expect(plans.map((a) => (a.data as { withdrawn: unknown }).withdrawn)).toEqual([
      WITHDRAWING.withdrawn,
      [],
    ])
    expect(plans[0]?.body_md).toContain(
      'Withdrawn by the owner:\n- AC2 — Drop AC2: the file is gone.',
    )
  })

  it('refuses words from another spec version, and accepts the run’s own gate', async () => {
    const { client, runId, taskId } = await twoCriteria()
    const other = await getTestDb()
      .insertInto('runs')
      .values({
        task_id: taskId,
        kind: 'delivery',
        number: 2,
        spec_version: 2,
        status: 'failed',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await gate(other.id, { text: ANSWER })
    const refused = await client.callTool({ name: 'save_plan', arguments: WITHDRAWING })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('withdrawn_answer_not_found AC2')
    expect(await stored(runId, 'plan')).toEqual([])
    await gate(runId, { text: `Please. ${ANSWER}` })
    expect(
      (await client.callTool({ name: 'save_plan', arguments: WITHDRAWING })).isError,
    ).toBeFalsy()
  })

  it('saves a withdrawn verdict only once the owner approved the plan, and records the answer', async () => {
    const { client, runId } = await twoCriteria()
    await gate(runId, { text: ANSWER })
    await client.callTool({ name: 'save_plan', arguments: WITHDRAWING })
    const refused = await client.callTool({ name: 'save_report', arguments: REPORT })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('withdrawn_not_in_plan AC2')
    expect(await stored(runId, 'verify_report')).toEqual([])
    const [plan] = await stored(runId, 'plan')
    await gate(runId, { option_id: 'approve' }, plan?.body_md)
    expect((await client.callTool({ name: 'save_report', arguments: REPORT })).isError).toBeFalsy()
    const [report] = await stored(runId, 'verify_report')
    expect((report?.data as { withdrawn: unknown }).withdrawn).toEqual([
      { criterion: 'AC2', answer: ANSWER },
    ])
    expect(report?.body_md).toContain('| AC2 | ⊘ withdrawn |')
  })

  it('records an empty withdrawn list on a report with no withdrawn verdict', async () => {
    const { client, runId } = await session()
    const report = { summary: 's', criteria: [{ id: 'AC1', status: 'pass', evidence: 'x' }] }
    await client.callTool({ name: 'save_report', arguments: report })
    const [saved] = await stored(runId, 'verify_report')
    expect((saved?.data as { withdrawn: unknown }).withdrawn).toEqual([])
  })

  it.each([
    [
      'save_plan',
      [
        'withdrawn',
        'changed criterion',
        'quotes the owner’s',
        'no row in the checks table',
        'never has confidence high',
      ],
    ],
    [
      'save_report',
      [
        'withdrawn',
        'Withdrawn by the owner',
        'plan-gate answers',
        'the owner’s answer',
        'never goes back to Build',
      ],
    ],
  ] as const)('describes the withdrawal in %s', async (tool, phrases) => {
    const { client } = await session()
    const { tools } = await client.listTools()
    const description = (tools.find((t) => t.name === tool)?.description ?? '').toLowerCase()
    for (const phrase of phrases) expect(description).toContain(phrase.toLowerCase())
    expect(description).not.toContain('every acceptance criterion gets a check')
  })
})

describe('request_approval', () => {
  const ask = {
    question: 'Which colour should the button be?',
    options: [
      { id: 'a', label: 'Red' },
      { id: 'b', label: 'Blue', impact: 'Matches the logo' },
    ],
    recommendation: 'b',
    context_md: 'The logo is blue.',
  }
  const PAUSED =
    'Paused: the owner will answer on the board, and the answer will arrive as your next message. End your turn now.'

  it('pauses the run on the agent’s question and tells it to stop', async () => {
    const { client, taskId, runId, phaseId } = await session()
    const result = await client.callTool({ name: 'request_approval', arguments: ask })
    expect(result.isError).toBeFalsy()
    expect(text(result)).toBe(PAUSED)
    const approval = await getTestDb()
      .selectFrom('approval_requests')
      .select(['kind', 'phase_id', 'question', 'options', 'recommendation', 'status'])
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(approval).toEqual({
      kind: 'question',
      phase_id: phaseId,
      question: ask.question,
      options: ask.options,
      recommendation: 'b',
      status: 'open',
    })
    const task = await getTestDb()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.state).toBe('needs_approval')
  })

  it('gives an out-of-plan request the server’s options', async () => {
    const { client, runId } = await session()
    const result = await client.callTool({
      name: 'request_approval',
      arguments: {
        kind: 'out_of_plan',
        question: 'The fix needs the shared HTTP client.',
        files: ['src/http.ts'],
        options: [{ id: 'x', label: 'Let me' }],
      },
    })
    expect(text(result)).toBe(PAUSED)
    const approval = await getTestDb()
      .selectFrom('approval_requests')
      .select(['options', 'files'])
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(approval).toEqual({
      options: [
        { id: 'allow', label: 'Allow the change' },
        { id: 'refuse', label: 'Keep to the plan' },
      ],
      files: ['src/http.ts'],
    })
  })

  it('accepts a migration request with 20,000 characters of code', async () => {
    const { client, runId } = await session()
    const result = await client.callTool({
      name: 'request_approval',
      arguments: {
        kind: 'migration',
        question: 'Adds a column; down drops it.',
        files: ['server/src/db/migrations/004_x.ts'],
        context_md: 'x'.repeat(20_000),
        options: [{ id: 'x', label: 'Let me' }],
      },
    })
    expect(text(result)).toBe(PAUSED)
    const approval = await getTestDb()
      .selectFrom('approval_requests')
      .select(['options', 'files'])
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(approval.options).toEqual([
      { id: 'allow', label: 'Allow the migration' },
      { id: 'refuse', label: 'Keep to the plan' },
    ])
  })

  const MIGRATION = {
    kind: 'migration',
    question: 'Adds a column.',
    files: ['server/src/db/migrations/004_x.ts'],
    context_md: 'code',
  }
  it.each([
    ['no files', { ...MIGRATION, files: undefined }, /files/],
    ['two files', { ...MIGRATION, files: ['a/migrations/x.ts', 'a/migrations/y.ts'] }, /files/],
    ['an absolute path', { ...MIGRATION, files: ['/etc/x'] }, /files/],
    ['a blank question', { ...MIGRATION, question: ' ' }, /question/],
    ['blank code', { ...MIGRATION, context_md: ' ' }, /context_md/],
    ['too much code', { ...MIGRATION, context_md: 'x'.repeat(20_001) }, /context_md/],
    [
      'a fenced file',
      { ...MIGRATION, context_md: '```ts\nx\n```' },
      /context_md: fenced; send the raw file in context_md, without a Markdown code fence/,
    ],
  ])('refuses a migration request with %s, pausing nothing', async (_name, args, finding) => {
    const { client, runId } = await session()
    const result = await client.callTool({ name: 'request_approval', arguments: args })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(finding)
    const open = await getTestDb()
      .selectFrom('approval_requests')
      .select('id')
      .where('run_id', '=', runId)
      .execute()
    expect(open).toEqual([])
  })

  it('describes formatting before asking and a single Write after', async () => {
    const { client } = await session()
    const tools = await client.listTools()
    const description = tools.tools.find((tool) => tool.name === 'request_approval')?.description
    expect(description).toMatch(/format the file as the project’s formatter would/)
    expect(description).toMatch(/npx prettier --stdin-filepath/)
    expect(description).toMatch(/single Write/)
  })

  it.each([
    ['a recommendation naming no option', { ...ask, recommendation: 'z' }, /recommendation/],
    ['an out-of-plan request without files', { kind: 'out_of_plan', question: 'Can I?' }, /files/],
  ])('refuses %s, naming what is wrong', async (_name, args, finding) => {
    const { client } = await session()
    const result = await client.callTool({ name: 'request_approval', arguments: args })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(finding)
  })

  it('refuses a second question while the first waits, telling the agent to stop', async () => {
    const { client } = await session()
    await client.callTool({ name: 'request_approval', arguments: ask })
    const again = await client.callTool({ name: 'request_approval', arguments: ask })
    expect(again.isError).toBe(true)
    expect(text(again)).toBe('This run is already waiting for an answer. End your turn now.')
  })

  it('refuses a question when no phase of the run is running', async () => {
    const { client, phaseId } = await session()
    await getTestDb()
      .updateTable('phases')
      .set({ status: 'succeeded' })
      .where('id', '=', phaseId)
      .execute()
    const result = await client.callTool({ name: 'request_approval', arguments: ask })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('No phase of this run is running; nothing was asked.')
  })
})

/** An MCP client holding a token for a running spec run in its Spec phase, the card drafting. */
async function specSession(
  options: {
    versions?: number
    phase?: 'running' | 'paused'
    /** A temporary directory with these files (path to content) as the run's worktree. */
    worktree?: Record<string, string>
    /** Directories to make in that worktree. */
    directories?: string[]
  } = {},
) {
  const db = getTestDb()
  const { id: projectId } = await seedProject(db)
  const { id: taskId } = await seedTask(db, projectId, { state: 'spec_draft' })
  const versions = options.versions ?? 0
  let worktree: string | null = null
  if (options.worktree !== undefined) {
    worktree = mkdtempSync(join(tmpdir(), 'aidp-spec-wt-'))
    for (const directory of options.directories ?? [])
      mkdirSync(join(worktree, directory), { recursive: true })
    for (const [path, content] of Object.entries(options.worktree)) {
      mkdirSync(join(worktree, path, '..'), { recursive: true })
      writeFileSync(join(worktree, path), content)
    }
  }
  for (let version = 1; version <= versions; version++)
    await db
      .insertInto('specs')
      .values({ task_id: taskId, version, body_md: `v${version}`, status: 'draft', criteria: null })
      .execute()
  const { id: runId } = await db
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'spec',
      number: 1,
      spec_version: versions === 0 ? null : versions,
      status: 'running',
      started_at: new Date(),
      worktree_path: worktree,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('phases')
    .values({
      id: crypto.randomUUID(),
      run_id: runId,
      name: 'spec',
      attempt: 1,
      agent: 'spec-writer',
      model: 'opus',
      status: options.phase ?? 'running',
      started_at: new Date(),
    })
    .execute()
  const token = (
    await app.inject({ method: 'POST', url: `/api/runner/runs/${runId}/tokens`, headers: auth })
  ).json().token as string
  const client = new Client({ name: 'test', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  await client.connect(transport as Transport)
  return { taskId, runId, client }
}

const versions = (taskId: string) =>
  getTestDb()
    .selectFrom('specs')
    .select(['version', 'body_md', 'status', 'run_id'])
    .where('task_id', '=', taskId)
    .orderBy('version')
    .execute()
const saveSpec = (client: Client, body_md: string) =>
  client.callTool({ name: 'save_spec', arguments: { body_md } })

// Slice 3 spec §7: one version per draft, the lint in the reply, and no move of the card.
describe('save_spec', () => {
  it('saves the draft as the next version, supersedes the earlier one, and answers the lint', async () => {
    const { client, taskId, runId } = await specSession({ versions: 1 })
    const result = await saveSpec(client, GOOD_SPEC)
    expect(result.isError).toBeFalsy()
    expect(text(result)).toBe('Saved v2. Lint: clean.')
    expect(await versions(taskId)).toEqual([
      { version: 1, body_md: 'v1', status: 'superseded', run_id: null },
      { version: 2, body_md: GOOD_SPEC, status: 'draft', run_id: runId },
    ])
    const task = await getTestDb()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.state).toBe('spec_draft')
  })

  it('rewrites its own version on a second save, and names what the lint found', async () => {
    const { client, taskId } = await specSession()
    await saveSpec(client, '## Requirements\n')
    const result = await saveSpec(client, '## Requirements\n- It retries\n')
    expect(text(result)).toContain('Saved v1. It cannot be approved yet:')
    expect(text(result)).toContain('This requirement needs an id like R3: “It retries”.')
    expect(await versions(taskId)).toEqual([
      expect.objectContaining({ version: 1, body_md: '## Requirements\n- It retries\n' }),
    ])
  })

  it('names a prose line under Requirements', async () => {
    const { client } = await specSession()
    const result = await saveSpec(
      client,
      '## Requirements\n1. R1 – a\nIt also retries.\n\n## Acceptance criteria\n- AC1 (R1): Given x Then y\n',
    )
    expect(text(result)).toContain(
      'Under Requirements every line must be an item or indented under one: “It also retries.”.',
    )
  })

  it('refuses a delivery run, and saves nothing', async () => {
    const { client, taskId } = await session()
    const result = await saveSpec(client, GOOD_SPEC)
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/spec run/)
    expect(await versions(taskId)).toHaveLength(1)
  })

  it('refuses a draft whose phase is not running', async () => {
    const { client, taskId } = await specSession({ phase: 'paused' })
    const result = await saveSpec(client, GOOD_SPEC)
    expect(result.isError).toBe(true)
    expect(await versions(taskId)).toEqual([])
  })

  it('refuses a spec over 50 000 characters', async () => {
    const { client, taskId } = await specSession()
    const result = await saveSpec(client, 'x'.repeat(50_001))
    expect(result.isError).toBe(true)
    expect(await versions(taskId)).toEqual([])
  })
})

/** A spec whose Context says `context`. */
const specCiting = (context: string) => `## Context\n${context}\n${GOOD_SPEC}`

describe('save_spec, citations', () => {
  const A_TS = { 'src/a.ts': 'one\ntwo\nthree\n' }

  it('answers as it does today when every cited place holds', async () => {
    const { client } = await specSession({ worktree: A_TS })
    const result = await saveSpec(client, specCiting('- It reads `src/a.ts:2`.'))
    expect(text(result)).toBe('Saved v1. Lint: clean.')
  })

  it('names each cited place that does not hold, and still saves the body', async () => {
    const { client, taskId } = await specSession({ worktree: A_TS })
    const body = specCiting('- `src/gone.ts:1` and `src/a.ts:9`.')
    const result = await saveSpec(client, body)
    expect(result.isError).toBeFalsy()
    const reply = text(result)
    expect(reply).toMatch(/^Saved v1\./)
    expect(reply).toContain('`src/gone.ts:1`: no such file')
    expect(reply).toContain('`src/a.ts:9`: line out of range; the file has 3 lines')
    expect(reply).toContain('save again')
    expect(await versions(taskId)).toEqual([expect.objectContaining({ version: 1, body_md: body })])
  })

  it.each([
    { name: 'an absolute path', cited: '`/etc/hosts:1`' },
    { name: 'a path with a .. segment', cited: '`../x/y.ts:1`' },
    { name: 'a directory', cited: '`src/lib:1`' },
  ])('reports $name as not there', async ({ cited }) => {
    const { client } = await specSession({ worktree: A_TS, directories: ['src/lib'] })
    const reply = text(await saveSpec(client, specCiting(`- ${cited}.`)))
    expect(reply).toContain(`${cited}: no such file`)
  })

  it('makes no check when the run has no worktree', async () => {
    const { client } = await specSession()
    const result = await saveSpec(client, specCiting('- `src/gone.ts:1`.'))
    expect(text(result)).toBe('Saved v1. Lint: clean.')
  })

  it('follows the lint’s text with the citation block', async () => {
    const { client } = await specSession({ worktree: A_TS })
    const reply = text(
      await saveSpec(client, '## Context\n- `src/gone.ts:1`\n## Requirements\n- It retries\n'),
    )
    expect(reply).toContain('cannot be approved yet')
    expect(reply.indexOf('cannot be approved yet')).toBeLessThan(
      reply.indexOf('src/gone.ts:1`: no such file'),
    )
  })
})

describe('get_spec, in a spec run', () => {
  it('returns the latest version, the one a redraft starts from', async () => {
    const { client } = await specSession({ versions: 2 })
    expect(
      JSON.parse(text(await client.callTool({ name: 'get_spec', arguments: {} }))),
    ).toMatchObject({ version: 2, body_md: 'v2' })
  })

  it('says so when the task has no spec yet', async () => {
    const { client } = await specSession()
    expect(text(await client.callTool({ name: 'get_spec', arguments: {} }))).toBe(
      'This task has no spec yet.',
    )
  })
})

describe('request_approval with a batch', () => {
  it('numbers the questions, pauses the run, and tells the agent to stop', async () => {
    const { client, runId } = await session()
    const result = await client.callTool({
      name: 'request_approval',
      arguments: {
        kind: 'questions',
        questions: [
          {
            question: 'How often?',
            options: [{ id: 'three', label: 'Three times' }],
            recommendation: 'three',
          },
          { question: 'Which errors?' },
        ],
      },
    })
    expect(result.isError).toBeFalsy()
    expect(text(result)).toMatch(/^Paused:/)
    const approval = await getTestDb()
      .selectFrom('approval_requests')
      .select(['kind', 'question', 'questions'])
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow()
    expect(approval).toMatchObject({
      kind: 'questions',
      question: '2 questions about the spec',
      questions: [{ id: 'q1' }, { id: 'q2' }],
    })
  })

  it('refuses a batch whose question names no option it offers, naming the field', async () => {
    const { client } = await session()
    const result = await client.callTool({
      name: 'request_approval',
      arguments: {
        kind: 'questions',
        questions: [{ question: 'How often?', recommendation: 'z' }],
      },
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('questions[0].recommendation: unknown option')
  })
})

async function titleSession() {
  const project = await seedProject(getTestDb())
  const task = await seedTask(getTestDb(), project.id)
  const runId = await seedTitleRun(getTestDb(), task.id)
  await app.inject({
    method: 'POST',
    url: '/api/runner/claim',
    headers: auth,
    payload: { runner_id: 'r1', kinds: ['title'] },
  })
  const token = (
    await app.inject({ method: 'POST', url: `/api/runner/runs/${runId}/tokens`, headers: auth })
  ).json().token as string
  await getTestDb()
    .insertInto('phases')
    .values({
      id: crypto.randomUUID(),
      run_id: runId,
      name: 'title',
      attempt: 1,
      agent: 'title-writer',
      model: 'sonnet',
      status: 'running',
      started_at: new Date(),
    })
    .execute()
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }) as Transport,
  )
  return { taskId: task.id, runId, client }
}
const suggest = (client: Client, title: string, reason = 'names drop_draft') =>
  client.callTool({ name: 'suggest_title', arguments: { title, reason } })
const titleArtifacts = (runId: string) =>
  getTestDb().selectFrom('artifacts').selectAll().where('run_id', '=', runId).execute()

describe('suggest_title', () => {
  it('stores one artifact and rewrites it on a second call, changing nothing else', async () => {
    const { client, runId, taskId } = await titleSession()
    const first = await suggest(client, 'First')
    expect(text(first)).toBe('Suggested: First')
    expect(text(await suggest(client, 'Second', 'other reason'))).toBe('Suggested: Second')
    const artifacts = await titleArtifacts(runId)
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0]).toMatchObject({
      kind: 'title',
      data: { title: 'Second', reason: 'other reason', decision: null },
    })
    const task = await getTestDb()
      .selectFrom('tasks')
      .select(['title', 'state'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task).toEqual({ title: 'Retry webhooks', state: 'backlog' })
  })

  it('is refused for a delivery run', async () => {
    const { client, runId } = await session()
    const result = await suggest(client, 'T')
    expect(result.isError).toBe(true)
    expect(await titleArtifacts(runId)).toEqual([])
  })

  it('refuses a blank title and names the field, storing nothing', async () => {
    const { client, runId } = await titleSession()
    const result = await suggest(client, '  ')
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('title: must not be blank')
    expect(await titleArtifacts(runId)).toEqual([])
  })
})

describe('get_question for a plan review: approval_note', () => {
  async function helpClient(note: string | null) {
    const db = getTestDb()
    const run = await seedRunningRun(db)
    await db
      .updateTable('specs')
      .set({ approval_note: note })
      .where('task_id', '=', run.taskId)
      .execute()
    const approval = await db
      .insertInto('approval_requests')
      .values({
        run_id: run.runId,
        kind: 'plan',
        question: 'Approve?',
        options: '[]',
        recommendation: null,
        phase_id: null,
        checkpoint: null,
        context_md: 'step 1',
        status: 'open',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const help = await db
      .insertInto('helps')
      .values({
        run_id: run.runId,
        approval_id: approval.id,
        decision: 'question',
        mode: 'review_plan',
        status: 'running',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const server = new McpServer({ name: 'board', version: '1.0.0' })
    registerBoardTools(server, {
      db,
      runId: run.runId,
      taskId: run.taskId,
      helpId: help.id,
      clock: () => new Date(),
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(b)
    return client
  }
  const questionOf = async (note: string | null) =>
    JSON.parse(
      text(await (await helpClient(note)).callTool({ name: 'get_question', arguments: {} })),
    )

  it('returns the note on the spec version the run works to', async () => {
    expect((await questionOf('keep the retry small')).approval_note).toBe('keep the retry small')
  })

  it('returns null for a spec without a note', async () => {
    expect((await questionOf(null)).approval_note).toBeNull()
  })

  it('has a save_help_result description that does not say a finding has an edit', async () => {
    const { tools } = await (await helpClient(null)).listTools()
    const description = tools.find((t) => t.name === 'save_help_result')?.description ?? ''
    expect(description).not.toBe('')
    expect(description).not.toMatch(/\bedit\b/)
  })
})

describe('save_build_report', () => {
  const NO_CALL = 'no Bash call in this Build phase ran the command'
  const NO_CALL_CD =
    'no Bash call in this Build phase ran the command: the saved command begins with a `cd … &&` the Bash call did not have; save the command exactly as the Bash call ran it'
  const NOT_KEPT =
    'the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed) does not contain the quoted failing line; a command that fails keeps only its start, so run a failing command with long output again as `f=$(mktemp); <command> > "$f" 2>&1; s=$?; tail -c 8000 "$f"; rm -f "$f"; exit $s` and save that whole line as the command'
  const LOAD_ONLY =
    'the failing line shows only a load failure; a test is seen failing only once every file and name it imports has loaded, so stub the missing file or name, as your instructions say, and run the test again'
  const NOT_BUILD = 'save_build_report belongs to a delivery run’s Build phase; nothing was saved.'

  interface Event {
    where: 'running' | 'other'
    tool: string
    command: string
    output_tail: string
    status: 'ok' | 'error'
  }
  const CMD = 'npx vitest run tests/unit/x.test.ts'
  const FAILING = 'AssertionError: expected 1 to be 2'
  const ran = (output_tail: string, over: Partial<Event> = {}): Event => ({
    where: 'running',
    tool: 'Bash',
    command: CMD,
    output_tail,
    status: 'ok',
    ...over,
  })
  const failing = (over: Record<string, unknown> = {}) => ({
    name: 'tests/unit/x.test.ts > adds',
    command: CMD,
    way: 'before_code',
    failing_line: FAILING,
    ...over,
  })
  const reason = {
    name: 'tests/unit/y.test.ts > guards',
    reason: 'guards_base',
    why: 'the base has it',
  }

  /** A delivery run with a running Build phase, and a finished Build of an earlier attempt. */
  async function buildSession(phaseName = 'build') {
    const s = await session()
    const db = getTestDb()
    await db
      .updateTable('phases')
      .set({ name: phaseName as 'build', agent: 'builder' })
      .where('id', '=', s.phaseId)
      .execute()
    const otherId = crypto.randomUUID()
    await db
      .insertInto('phases')
      .values({
        id: otherId,
        run_id: s.runId,
        name: 'build',
        attempt: 0,
        agent: 'builder',
        model: 'm',
        status: 'succeeded',
        started_at: new Date(Date.now() - 60_000),
      })
      .execute()
    const give = async (event: Event) => {
      await db
        .insertInto('events')
        .values({
          id: crypto.randomUUID(),
          run_id: s.runId,
          phase_id: event.where === 'running' ? s.phaseId : otherId,
          ts: new Date(),
          type: 'tool_call',
          agent: 'builder',
          model: null,
          tool: event.tool,
          target: event.command.slice(0, 200),
          status: event.status,
          duration_ms: 1,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          payload: JSON.stringify({
            tool_use_id: 'u',
            input: { command: event.command },
            output_tail: event.output_tail,
          }),
        } as never)
        .execute()
    }
    /** A phase_start event of the running phase (or of the other one), as the runner sends it. */
    const start = async (
      payload: Record<string, unknown>,
      where: 'running' | 'other' = 'running',
    ) => {
      await db
        .insertInto('events')
        .values({
          id: crypto.randomUUID(),
          run_id: s.runId,
          phase_id: where === 'running' ? s.phaseId : otherId,
          ts: new Date(),
          type: 'phase_start',
          agent: 'builder',
          model: 'm',
          tool: null,
          target: null,
          status: null,
          duration_ms: null,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          payload: JSON.stringify({ name: 'build', attempt: 1, session_id: 's', ...payload }),
        } as never)
        .execute()
    }
    return { ...s, give, start }
  }
  const saved = (runId: string) =>
    getTestDb()
      .selectFrom('artifacts')
      .selectAll()
      .where('run_id', '=', runId)
      .where('kind', '=', 'build_report')
      .execute()

  interface Row {
    name: string
    events: Event[]
    tests: unknown[]
    baseRuns?: unknown[]
    /** The running phase's phase_start payloads, in order; the default is one with ORIGINS. */
    starts?: Record<string, unknown>[]
    /** A phase_start of the other phase. */
    otherStart?: Record<string, unknown>
    result: { saved: number; runs?: number; notices?: string[] } | { refused: [string, string][] }
  }
  const FULL = 'abc1234def567890abc1234def567890abc12345'
  const HASH = FULL.slice(0, 7)
  const TALLY = 'runs 3 passed 2 failed 1'
  const NO_TALLY =
    'the quoted lines hold no tally: one of them must be exactly `runs <n> passed <n> failed <n>`, printed by the command'
  const TALLY_NOT_WHOLE =
    'the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that succeeded, about the first 10 KB of one that failed) has no line that is exactly quoted line 1, a tally'
  const MERGE_BASE = ran(FULL, { command: 'git merge-base HEAD origin/main' })
  const ORIGIN = 'fedcba9876543210fedcba9876543210fedcba98'
  const HEAD = '1111111222222233333334444444555555566666'
  const ORIGINS = [{ base_commits: [FULL, ORIGIN] }]
  const NO_RECORDED =
    'the runner recorded no base commit for this Build phase: a base run is saved once the Build resumes or its next attempt starts'
  const NONE_BEGUN = (list: string) =>
    `the base commit begins none of the commits the runner recorded for this Build phase: ${list}`
  const baseRun = (over: Record<string, unknown> = {}) => ({
    criterion: 'AC1',
    command: CMD,
    base_commit: HASH,
    runs: 3,
    passed: 2,
    failed: 1,
    quoted_lines: [TALLY],
    ...over,
  })
  const BASE_EVENTS = [ran(TALLY)]
  const TYPE_ERROR = 'TypeError: keeperProblem is not a function'
  const FRAME = '108|     throw new GitError(command, output)'
  const cannotRun = { name: 'tests/unit/c.test.ts > c', reason: 'cannot_run', why: 'no docker' }
  const ROWS: Row[] = [
    {
      name: 'a failing run its Bash event backs',
      events: [ran(`x\n${FAILING}\ny`)],
      tests: [failing()],
      result: { saved: 1 },
    },
    {
      name: 'a failing run with stubs and changed assertions',
      events: [ran(FAILING)],
      tests: [
        failing({
          stubs: [{ file: 'src/x.ts', name: 'add', kept: 'stubbed' }],
          changed_assertions: true,
        }),
      ],
      result: { saved: 1 },
    },
    {
      name: 'a failing run whose only Bash event has status error',
      events: [ran(`Exit code 1\n${FAILING}`, { status: 'error' })],
      tests: [failing()],
      result: { saved: 1 },
    },
    { name: 'a reason with no Bash event', events: [], tests: [reason], result: { saved: 1 } },
    {
      name: 'a command no Bash event ran',
      events: [ran(FAILING, { command: 'ls' })],
      tests: [failing()],
      result: { refused: [[failing().name, NO_CALL]] },
    },
    {
      name: 'a command with a cd prefix the Bash event did not have',
      events: [ran(FAILING)],
      tests: [failing({ command: `cd /w/server && ${CMD}` })],
      result: { refused: [[failing().name, NO_CALL_CD]] },
    },
    {
      name: 'a command that ran without the line in its output',
      events: [ran('all passed')],
      tests: [failing()],
      result: { refused: [[failing().name, NOT_KEPT]] },
    },
    {
      name: 'a line present only once ANSI escapes are removed',
      events: [ran('\u001b[31mAssertionError: expected\u001b[0m 1 to be 2')],
      tests: [failing()],
      result: { saved: 1 },
    },
    {
      name: 'a command and line that differ by space',
      events: [ran(FAILING)],
      tests: [failing({ command: `  ${CMD}\n`, failing_line: ` ${FAILING}  ` })],
      result: { saved: 1 },
    },
    {
      name: 'a matching Bash event of another phase',
      events: [ran(FAILING, { where: 'other' })],
      tests: [failing()],
      result: { refused: [[failing().name, NO_CALL]] },
    },
    {
      name: 'a matching command run by another tool',
      events: [ran(FAILING, { tool: 'Read' })],
      tests: [failing()],
      result: { refused: [[failing().name, NO_CALL]] },
    },
    {
      name: 'a load failure its event backs',
      events: [ran("Error: Cannot find module '../../src/x.js'")],
      tests: [failing({ failing_line: "Error: Cannot find module '../../src/x.js'" })],
      result: { refused: [[failing().name, LOAD_ONLY]] },
    },
    {
      name: 'one valid and one refused entry',
      events: [ran(FAILING)],
      tests: [failing(), failing({ name: 'tests/unit/z.test.ts > other', command: 'nope' })],
      result: { refused: [['tests/unit/z.test.ts > other', NO_CALL]] },
    },
    {
      name: 'one valid base run and no tests',
      events: BASE_EVENTS,
      tests: [],
      baseRuns: [baseRun()],
      result: { saved: 0, runs: 1 },
    },
    {
      name: 'one valid test and one valid base run',
      events: [ran(`${FAILING}\n${TALLY}`)],
      tests: [failing()],
      baseRuns: [baseRun()],
      result: { saved: 1, runs: 1 },
    },
    {
      name: 'a base run on the origin commit',
      events: BASE_EVENTS,
      tests: [],
      baseRuns: [baseRun({ base_commit: ORIGIN })],
      result: { saved: 0, runs: 1 },
    },
    {
      name: 'a base run on a commit only a later resumed phase_start recorded',
      events: BASE_EVENTS,
      starts: [{ base_commits: [HEAD] }, { resumed: true, base_commits: [FULL, ORIGIN] }],
      tests: [],
      baseRuns: [baseRun()],
      result: { saved: 0, runs: 1 },
    },
    {
      name: 'a phase_start with no base_commits, though a git merge-base call printed the hash',
      events: [ran(TALLY), MERGE_BASE],
      starts: [{}],
      tests: [],
      baseRuns: [baseRun()],
      result: { refused: [['base run AC1', NO_RECORDED]] },
    },
    {
      name: 'a hash only a git merge-base HEAD HEAD call printed',
      events: [ran(TALLY), ran(HEAD, { command: 'git merge-base HEAD HEAD' })],
      tests: [],
      baseRuns: [baseRun({ base_commit: HEAD.slice(0, 7) })],
      result: { refused: [['base run AC1', NONE_BEGUN(`${FULL}, ${ORIGIN}`)]] },
    },
    {
      name: 'a commit recorded only on another phase’s phase_start',
      events: BASE_EVENTS,
      starts: [{ base_commits: [ORIGIN] }],
      otherStart: { base_commits: [FULL] },
      tests: [],
      baseRuns: [baseRun()],
      result: { refused: [['base run AC1', NONE_BEGUN(ORIGIN)]] },
    },
    {
      name: 'a valid test and a refused base run',
      events: [ran(`${FAILING}\n${TALLY}`)],
      tests: [failing()],
      baseRuns: [baseRun({ base_commit: HEAD.slice(0, 7) })],
      result: {
        refused: [['base run AC1', NONE_BEGUN(`${FULL}, ${ORIGIN}`)]],
      },
    },
    {
      name: 'a base run whose quoted lines hold no tally line',
      events: [ran('Test Files  1 failed (1)\nexit code 0')],
      tests: [],
      baseRuns: [
        baseRun({
          runs: 1,
          passed: 1,
          failed: 0,
          quoted_lines: ['Test Files  1 failed (1)', 'exit code 0'],
        }),
      ],
      result: { refused: [['base run AC1', NO_TALLY]] },
    },
    {
      name: 'a base run whose tally is only inside a longer output line',
      events: [ran(`x${TALLY}`)],
      tests: [],
      baseRuns: [baseRun()],
      result: { refused: [['base run AC1', TALLY_NOT_WHOLE]] },
    },
    {
      name: 'a failing line of only space',
      events: [ran(FAILING)],
      tests: [failing({ failing_line: '   ' })],
      result: { refused: [[failing().name, 'the failing line is blank']] },
    },
    {
      name: 'a refused test and a refused base run, tests first',
      events: [ran(FAILING)],
      tests: [failing({ command: 'nope' })],
      baseRuns: [baseRun({ criterion: 'AC7' })],
      result: {
        refused: [
          [failing().name, NO_CALL],
          ['base run AC7', 'the spec has no criterion AC7'],
        ],
      },
    },
    {
      name: 'a TypeError that is not a function, saved with a notice',
      events: [ran(TYPE_ERROR)],
      tests: [failing({ failing_line: TYPE_ERROR })],
      result: { saved: 1, notices: [`- ${failing().name}: ${TYPEERROR_NOTICE}`] },
    },
    {
      name: 'a cannot_run reason, saved with a notice',
      events: [],
      tests: [cannotRun],
      result: { saved: 1, notices: [`- ${cannotRun.name}: ${CANNOT_RUN_NOTICE}`] },
    },
    {
      name: 'a code-frame line and a cannot_run reason, refused with no notice',
      events: [ran(FRAME)],
      tests: [failing({ failing_line: FRAME }), cannotRun],
      result: { refused: [[failing().name, CODE_FRAME]] },
    },
  ]

  it.each(ROWS)('$name', async ({ events, starts, otherStart, tests, baseRuns, result }) => {
    const { client, runId, phaseId, give, start } = await buildSession()
    for (const payload of starts ?? ORIGINS) await start(payload)
    if (otherStart !== undefined) await start(otherStart, 'other')
    for (const event of events) await give(event)
    const answer = await client.callTool({
      name: 'save_build_report',
      arguments: baseRuns === undefined ? { tests } : { tests, base_runs: baseRuns },
    })
    const rows = await saved(runId)
    if ('saved' in result) {
      expect(answer.isError).toBeFalsy()
      expect(text(answer).split('\n')).toEqual([
        `Build report saved: ${result.saved} tests and ${result.runs ?? 0} base runs.`,
        ...(result.notices ?? []),
      ])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ phase_id: phaseId, kind: 'build_report' })
      expect(rows[0]?.data).toEqual({ tests, base_runs: baseRuns ?? [] })
      if (tests.length > 0) expect(rows[0]?.body_md).toContain((tests[0] as { name: string }).name)
    } else {
      expect(answer.isError).toBe(true)
      const lines = text(answer).split('\n')
      expect(lines[0]).toBe('The build report was not saved:')
      expect(lines.slice(1)).toEqual(result.refused.map(([n, r]) => `- ${n}: ${r}`))
      expect(rows).toEqual([])
    }
  })

  interface StubRow {
    name: string
    stub: Record<string, unknown>
    saved: boolean
  }
  const STUB_ROWS: StubRow[] = [
    { name: 'stubbed with no removed', stub: { file: 'a.ts', kept: 'stubbed' }, saved: true },
    { name: 'whole with no removed', stub: { file: 'a.ts', kept: 'whole' }, saved: true },
    {
      name: 'partial with removed of 1 character',
      stub: { file: 'a.ts', name: 'add', kept: 'partial', removed: 'x' },
      saved: true,
    },
    {
      name: 'partial with removed of 500 characters',
      stub: { file: 'a.ts', kept: 'partial', removed: 'x'.repeat(500) },
      saved: true,
    },
    { name: 'partial with none', stub: { file: 'a.ts', kept: 'partial' }, saved: false },
    {
      name: 'partial with an empty string',
      stub: { file: 'a.ts', kept: 'partial', removed: '' },
      saved: false,
    },
    {
      name: 'partial with 501 characters',
      stub: { file: 'a.ts', kept: 'partial', removed: 'x'.repeat(501) },
      saved: false,
    },
    {
      name: 'stubbed with removed',
      stub: { file: 'a.ts', kept: 'stubbed', removed: 'x' },
      saved: false,
    },
    {
      name: 'whole with removed',
      stub: { file: 'a.ts', kept: 'whole', removed: 'x' },
      saved: false,
    },
    { name: 'an unknown field', stub: { file: 'a.ts', kept: 'whole', extra: 1 }, saved: false },
  ]

  it.each(STUB_ROWS)('a stub: $name', async ({ stub, saved: ok }) => {
    const { client, runId, give, start } = await buildSession()
    for (const payload of ORIGINS) await start(payload)
    await give(ran(FAILING))
    const answer = await client.callTool({
      name: 'save_build_report',
      arguments: { tests: [failing({ stubs: [stub] })] },
    })
    const rows = await saved(runId)
    if (ok) {
      expect(answer.isError).toBeFalsy()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.data).toEqual({ tests: [failing({ stubs: [stub] })], base_runs: [] })
    } else {
      expect(answer.isError).toBe(true)
      expect(rows).toEqual([])
    }
  })

  it('keeps removed as given and renders a partial stub', async () => {
    const { client, runId, give, start } = await buildSession()
    for (const payload of ORIGINS) await start(payload)
    await give(ran(FAILING))
    const stub = { file: 'src/a.ts', name: 'add', kept: 'partial', removed: 'the wake-up lines' }
    await client.callTool({
      name: 'save_build_report',
      arguments: { tests: [failing({ stubs: [stub] })] },
    })
    const [row] = await saved(runId)
    const data = row?.data as { tests: { stubs: unknown[] }[] }
    expect(data.tests[0]?.stubs).toEqual([stub])
    expect(row?.body_md).toContain('  - partial: src/a.ts add (removed: the wake-up lines)')
  })

  it('names partial and removed in the tool description', async () => {
    const { client } = await buildSession()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'save_build_report')?.description ?? ''
    expect(description).toContain('kept: stubbed, whole or partial')
    expect(description).toContain('removed')
  })

  it('says the command is exactly the Bash call’s text, with no cd added', async () => {
    const { client } = await buildSession()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'save_build_report')?.description ?? ''
    expect(description).toContain(
      'The command is exactly the Bash call’s text, with no `cd … &&` added.',
    )
  })

  it('describes the recorded-commit rule, not a git merge-base call', async () => {
    const { client } = await buildSession()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'save_build_report')?.description ?? ''
    expect(description).toContain(
      'when the runner recorded no base commit for this Build phase, or when base_commit begins none of the commits it recorded as the phase started or resumed (the merge-base of HEAD with origin/<base>, and the commit of origin/<base>); the refusal lists the recorded commits',
    )
    expect(description).not.toMatch(/merge-base call/)
  })

  it('saves nothing outside a delivery run’s Build phase', async () => {
    const { client, runId } = await buildSession('plan')
    const answer = await client.callTool({
      name: 'save_build_report',
      arguments: { tests: [reason] },
    })
    expect(answer.isError).toBe(true)
    expect(text(answer)).toBe(NOT_BUILD)
    expect(await saved(runId)).toEqual([])
  })

  const EMPTY =
    'save_build_report needs at least one entry in tests or base_runs; nothing was saved.'
  it.each([
    { name: 'both arrays empty', args: { tests: [], base_runs: [] } },
    { name: 'neither array', args: {} },
  ])('saves nothing for a call with $name', async ({ args }) => {
    const { client, runId } = await buildSession()
    const answer = await client.callTool({ name: 'save_build_report', arguments: args })
    expect(answer.isError).toBe(true)
    expect(text(answer)).toBe(EMPTY)
    expect(await saved(runId)).toEqual([])
  })

  it('checks the phase before the empty call', async () => {
    const { client } = await buildSession('plan')
    const answer = await client.callTool({ name: 'save_build_report', arguments: {} })
    expect(text(answer)).toBe(NOT_BUILD)
  })

  it('rejects an unknown field in a base-run entry', async () => {
    const { client, runId, give, start } = await buildSession()
    await start(ORIGINS[0] ?? {})
    for (const event of BASE_EVENTS) await give(event)
    const answer = await client.callTool({
      name: 'save_build_report',
      arguments: { base_runs: [baseRun({ extra: 1 })] },
    })
    expect(answer.isError).toBe(true)
    expect(await saved(runId)).toEqual([])
  })

  it('rejects an unknown field in an entry', async () => {
    const { client, runId } = await buildSession()
    const answer = await client.callTool({
      name: 'save_build_report',
      arguments: { tests: [{ ...reason, extra: 1 }] },
    })
    expect(answer.isError).toBe(true)
    expect(await saved(runId)).toEqual([])
  })
})

describe('stop_build', () => {
  const VALID = { check: 'the spec’s gate', result: 'the gate failed', why: 'the spec says stop' }
  const NOT_BUILD = 'stop_build belongs to a delivery run’s Build phase; nothing was saved.'
  const artifacts = (runId: string) =>
    getTestDb().selectFrom('artifacts').selectAll().where('run_id', '=', runId).execute()
  async function inPhase(name: 'plan' | 'build' | 'verify', kind: 'delivery' | 'spec') {
    const s = await session()
    await getTestDb()
      .updateTable('phases')
      .set({ name, agent: name === 'build' ? 'builder' : 'planner' })
      .where('id', '=', s.phaseId)
      .execute()
    await getTestDb().updateTable('runs').set({ kind }).where('id', '=', s.runId).execute()
    return s
  }

  it('saves one build_report with data.stop and no tests key', async () => {
    const { client, runId } = await inPhase('build', 'delivery')
    const answer = await client.callTool({ name: 'stop_build', arguments: VALID })
    expect(answer.isError).not.toBe(true)
    const rows = await artifacts(runId)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('build_report')
    const data = (
      typeof rows[0]?.data === 'string' ? JSON.parse(rows[0].data) : rows[0]?.data
    ) as Record<string, unknown>
    expect(data).toEqual({ stop: VALID })
    expect('tests' in data).toBe(false)
    expect(rows[0]?.body_md).toContain(VALID.check)
    expect(rows[0]?.body_md).toContain(VALID.result)
    expect(rows[0]?.body_md).toContain(VALID.why)
  })

  const REFUSED: { name: string; args: Record<string, unknown> }[] = [
    { name: 'a blank why', args: { ...VALID, why: '' } },
    { name: 'a why of spaces', args: { ...VALID, why: '   ' } },
    { name: 'a check of 301 characters', args: { ...VALID, check: 'c'.repeat(301) } },
    { name: 'an unknown field', args: { ...VALID, extra: 1 } },
    { name: 'a missing result', args: { check: VALID.check, why: VALID.why } },
  ]
  it.each(REFUSED)('refuses $name and saves nothing', async ({ args }) => {
    const { client, runId } = await inPhase('build', 'delivery')
    const answer = await client.callTool({ name: 'stop_build', arguments: args })
    expect(answer.isError).toBe(true)
    expect(await artifacts(runId)).toEqual([])
  })

  const OUTSIDE: { name: string; phase: 'plan' | 'build' | 'verify'; kind: 'delivery' | 'spec' }[] =
    [
      { name: 'a spec run’s phase', phase: 'plan', kind: 'spec' },
      { name: 'a Verify phase', phase: 'verify', kind: 'delivery' },
      { name: 'a Plan phase', phase: 'plan', kind: 'delivery' },
    ]
  it.each(OUTSIDE)('answers an error in $name and saves nothing', async ({ phase, kind }) => {
    const { client, runId } = await inPhase(phase, kind)
    const answer = await client.callTool({ name: 'stop_build', arguments: VALID })
    expect(answer.isError).toBe(true)
    expect(text(answer)).toBe(NOT_BUILD)
    expect(await artifacts(runId)).toEqual([])
  })
})

/** A session whose run has a worktree holding the given directories. */
async function sessionWithWorktree(directories: string[]) {
  const made = await session()
  const worktree = mkdtempSync(join(tmpdir(), 'aidp-wt-'))
  for (const directory of directories) mkdirSync(join(worktree, directory), { recursive: true })
  await getTestDb()
    .updateTable('runs')
    .set({ worktree_path: worktree })
    .where('id', '=', made.runId)
    .execute()
  return made
}

describe('directories in a plan and an out-of-plan request', () => {
  const COSTS = 'server/src/modules/costs'
  const SHOTS = 'tests/ui/__screenshots__/webkit'
  const planWith = (files: string[]) => ({
    ...PLAN,
    steps: [{ title: 'Costs', requirements: ['R1'], files }],
  })

  it.each([
    { name: 'a directory without a slash', files: [COSTS], refused: true },
    { name: 'the directory with a slash', files: [`${COSTS}/`], refused: false },
    { name: 'a path that does not exist', files: [`${COSTS}/new.ts`], refused: false },
    { name: 'the root /', files: ['/'], refused: true },
    { name: 'the root ./', files: ['./'], refused: true },
    { name: 'the root .', files: ['.'], refused: true },
  ])('save_plan with $name', async ({ files, refused }) => {
    const { client } = await sessionWithWorktree([COSTS])
    const result = await client.callTool({ name: 'save_plan', arguments: planWith(files) })
    expect(Boolean(result.isError)).toBe(refused)
    if (refused) {
      expect(text(result)).toContain('step 1')
      expect(text(result)).toContain(files[0]!)
    }
    if (refused && files[0] === COSTS) {
      expect(text(result)).toContain('end the path with /')
      expect(text(result)).toContain('name the files')
    }
  })

  it('refuses a directory without a slash in an out-of-plan request and opens nothing', async () => {
    const { client, runId } = await sessionWithWorktree([SHOTS])
    const result = await client.callTool({
      name: 'request_approval',
      arguments: {
        kind: 'out_of_plan',
        question: 'Baselines.',
        files: ['tests/ui/weight.spec.ts', SHOTS],
      },
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('files[1]')
    expect(text(result)).toContain('end the path with /')
    expect(text(result)).toContain('name the files')
    const open = await getTestDb()
      .selectFrom('approval_requests')
      .select('id')
      .where('run_id', '=', runId)
      .execute()
    expect(open).toEqual([])
  })

  it.each(['.', './', '/'])('refuses the root %s in an out-of-plan request', async (root) => {
    const { client } = await sessionWithWorktree([])
    const result = await client.callTool({
      name: 'request_approval',
      arguments: { kind: 'out_of_plan', question: 'All of it.', files: [root] },
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('files[0]')
    expect(text(result)).toContain('worktree root')
  })

  it('opens a request for the directory with a slash and pauses', async () => {
    const { client, runId } = await sessionWithWorktree([SHOTS])
    const result = await client.callTool({
      name: 'request_approval',
      arguments: { kind: 'out_of_plan', question: 'Baselines.', files: [`${SHOTS}/`] },
    })
    expect(result.isError).toBeFalsy()
    const open = await getTestDb()
      .selectFrom('approval_requests')
      .select('status')
      .where('run_id', '=', runId)
      .execute()
    expect(open).toEqual([{ status: 'open' }])
  })

  it.each(['save_plan', 'request_approval'])(
    'says in the %s description what / covers',
    async (name) => {
      const { client } = await session()
      const description = (await client.listTools()).tools.find((t) => t.name === name)?.description
      expect(description).toContain('ending `/` covers every file under it')
      expect(description).toContain('worktree’s root')
    },
  )
})

describe('save_report proofs', () => {
  const REPORT = {
    summary: 's',
    criteria: [{ id: 'AC1', status: 'pass', evidence: 'x' }],
  }
  const FAILING = (name: string) => ({
    name,
    command: 'c',
    way: 'before_code',
    failing_line: 'l',
  })
  const stored = (runId: string, kind: 'verify_report' | 'build_report' = 'verify_report') =>
    getTestDb()
      .selectFrom('artifacts')
      .selectAll()
      .where('run_id', '=', runId)
      .where('kind', '=', kind)
      .execute()

  /** A delivery run whose running phase is Verify, with Build phases of attempts 1 and 2. */
  async function verifySession() {
    const s = await session()
    const db = getTestDb()
    await db
      .updateTable('phases')
      .set({ name: 'verify', agent: 'verifier' })
      .where('id', '=', s.phaseId)
      .execute()
    const build = async (runId: string, attempt: number, tests: unknown[]) => {
      const id = crypto.randomUUID()
      await db
        .insertInto('phases')
        .values({
          id,
          run_id: runId,
          name: 'build',
          attempt,
          agent: 'builder',
          model: 'm',
          status: 'succeeded',
          started_at: new Date(Date.now() - 60_000),
        })
        .execute()
      await db
        .insertInto('artifacts')
        .values({
          run_id: runId,
          phase_id: id,
          kind: 'build_report',
          body_md: 'b',
          uri: null,
          data: JSON.stringify({ tests, base_runs: [] }),
        })
        .execute()
    }
    return { ...s, build }
  }

  it('refuses a delivery Verify report without proofs, and saves it with an empty list', async () => {
    const { client, runId } = await verifySession()
    const refused = await client.callTool({ name: 'save_report', arguments: REPORT })
    expect(refused.isError).toBe(true)
    expect(text(refused).split('\n')[0]).toBe('The report was not saved:')
    expect(text(refused)).toContain('- missing_proofs')
    expect(await stored(runId)).toEqual([])
    const saved = await client.callTool({
      name: 'save_report',
      arguments: { ...REPORT, proofs: [] },
    })
    expect(saved.isError).toBeFalsy()
    const [artifact] = await stored(runId)
    expect(artifact?.body_md).not.toContain('| Test |')
  })

  it('still saves a report without proofs in a plan phase', async () => {
    const { client, runId } = await session()
    expect((await client.callTool({ name: 'save_report', arguments: REPORT })).isError).toBeFalsy()
    expect(await stored(runId)).toHaveLength(1)
  })

  it('checks the claims against the saved entries of each attempt', async () => {
    const { client, runId, build } = await verifySession()
    await build(runId, 1, [FAILING('t > one')])
    await build(runId, 2, [
      FAILING('t > two'),
      { name: 't > stuck', reason: 'cannot_run', why: 'w' },
    ])
    const call = (proofs: unknown[], status = 'pass') =>
      client.callTool({
        name: 'save_report',
        arguments: { ...REPORT, criteria: [{ id: 'AC1', status, evidence: 'x' }], proofs },
      })
    const none = { criterion: 'AC1', test: 't > one', proof: 'none' }
    const refusedNone = await call([none])
    expect(text(refusedNone)).toContain('- pass_with_unproved_test AC1 t > one')
    const claim = (test: string, build_attempt: number) => ({
      criterion: 'AC1',
      test,
      proof: 'entry',
      build_attempt,
    })
    expect(text(await call([claim('t > two', 1)]))).toContain('- proof_not_saved t > two')
    expect(text(await call([claim('t > stuck', 2)]))).toContain('- proof_is_cannot_run t > stuck')
    expect(await stored(runId)).toEqual([])
    expect((await call([none], 'fail')).isError).toBeFalsy()
    expect((await call([claim('t > two', 2)])).isError).toBeFalsy()
    expect(await stored(runId)).toHaveLength(2)
  })

  it('reads the entries of an earlier run of the same task, and no other', async () => {
    const { client, runId, taskId, projectId, build } = await verifySession()
    const db = getTestDb()
    await db.updateTable('runs').set({ number: 2 }).where('id', '=', runId).execute()
    const earlier = await db
      .insertInto('runs')
      .values({ task_id: taskId, kind: 'delivery', number: 1, spec_version: 1, status: 'failed' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const otherTask = await seedTask(db, projectId, { number: 2 })
    const foreign = await db
      .insertInto('runs')
      .values({
        task_id: otherTask.id,
        kind: 'delivery',
        number: 1,
        spec_version: 1,
        status: 'failed',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await build(earlier.id, 1, [FAILING('t > old')])
    await build(foreign.id, 1, [FAILING('t > foreign')])
    const call = (test: string, run: number) =>
      client.callTool({
        name: 'save_report',
        arguments: {
          ...REPORT,
          proofs: [{ criterion: 'AC1', test, proof: 'entry', build_attempt: 1, run }],
        },
      })
    expect(text(await call('t > old', 2))).toContain('- proof_not_saved t > old')
    expect(text(await call('t > old', 3))).toContain('- proof_not_saved t > old')
    expect(text(await call('t > foreign', 1))).toContain('- proof_not_saved t > foreign')
    expect(await stored(runId)).toEqual([])
    expect((await call('t > old', 1)).isError).toBeFalsy()
  })

  it('stores the proofs in data and renders them, escaping a pipe', async () => {
    const { client, runId, build } = await verifySession()
    await build(runId, 2, [FAILING('t > a|b')])
    const proofs = [
      { criterion: 'AC1', test: 't > a|b', proof: 'entry', build_attempt: 2 },
      { criterion: 'AC1', test: 't > c', proof: 'none' },
    ]
    const result = await client.callTool({
      name: 'save_report',
      arguments: { ...REPORT, criteria: [{ id: 'AC1', status: 'fail', evidence: 'x' }], proofs },
    })
    expect(result.isError).toBeFalsy()
    const [artifact] = await stored(runId)
    expect((artifact?.data as { proofs: unknown }).proofs).toEqual(proofs)
    expect(artifact?.body_md).toContain('| AC1 | t > a\\|b | entry (attempt 2) |')
    expect(artifact?.body_md).toContain('| AC1 | t > c | none |')
  })

  it('rejects an unknown field and a build_attempt on none', async () => {
    const { client } = await verifySession()
    const bad = [
      { criterion: 'AC1', test: 't', proof: 'none', build_attempt: 1 },
      { criterion: 'AC1', test: 't', proof: 'entry' },
      { criterion: 'AC1', test: 't', proof: 'none', extra: 1 },
    ]
    for (const proof of bad) {
      const result = await client.callTool({
        name: 'save_report',
        arguments: { ...REPORT, proofs: [proof] },
      })
      expect(result.isError).toBe(true)
    }
  })

  it('describes proofs in the save_report description', async () => {
    const { client } = await session()
    const { tools } = await client.listTools()
    const description = tools.find((t) => t.name === 'save_report')?.description ?? ''
    expect(description).toContain('`proofs`')
    expect(description).toContain('`none`')
    expect(description).toContain('build attempt')
    expect(description).toContain('refuses a pass over a `none`')
  })
})

describe('get_decision on a spec review, with a prototype (AC16)', () => {
  // Three versions, the latest under review; `held` lists the versions that hold a page.
  it.each([
    { name: 'a version with a prototype', held: [3], prototype: 3, previous: false },
    { name: 'a version without, after one with', held: [2], prototype: null, previous: true },
    { name: 'a version and none ever', held: [], prototype: null, previous: false },
  ])('carries $prototype and $previous for $name', async (row) => {
    const db = getTestDb()
    const { id: projectId } = await seedProject(db)
    const { id: taskId } = await seedTask(db, projectId, { state: 'spec_review' })
    for (let version = 1; version <= 3; version++) {
      const spec = await db
        .insertInto('specs')
        .values({
          task_id: taskId,
          version,
          body_md: GOOD_SPEC,
          status: version === 3 ? 'draft' : 'superseded',
          criteria: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      if (row.held.includes(version))
        await db
          .insertInto('spec_prototypes')
          .values({ spec_id: spec.id, html: '<p>x</p>', states: '["default"]', kit_gaps: '[]' })
          .execute()
    }
    const asked = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/helps`,
      payload: { decision: 'spec_review', mode: 'review' },
    })
    expect(asked.statusCode, asked.body).toBe(201)
    const helpId = asked.json().id as string
    const { run_id } = await db
      .updateTable('helps')
      .set({ status: 'running', runner_id: 'r1' })
      .where('id', '=', helpId)
      .returning('run_id')
      .executeTakeFirstOrThrow()
    const server = new McpServer({ name: 'board', version: '1.0.0' })
    registerBoardTools(server, { db, runId: run_id, taskId, helpId, clock: () => new Date() })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(b)
    const record = JSON.parse(text(await client.callTool({ name: 'get_decision', arguments: {} })))
    expect(record.prototype?.version ?? null).toBe(row.prototype)
    expect(record.previous_version_had_prototype).toBe(row.previous)
  })
})
