import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PAUSED_REPLY } from '../../src/modules/mcp/board-tools.js'
import { seedRunningRun } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'
import {
  GOOD_DESCRIPTION,
  IMPROVEMENT_DESCRIPTION,
  addTask,
  propose,
  toolsFor,
  world,
  type World,
} from './proposal-world.js'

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
const proposals = (runId: string) =>
  db().selectFrom('proposals').selectAll().where('run_id', '=', runId).orderBy('number').execute()
const events = (runId: string) =>
  db()
    .selectFrom('events')
    .selectAll()
    .where('run_id', '=', runId)
    .where('type', '=', 'message')
    .execute()

describe('propose_task', () => {
  it('saves an unrelated proposal and leaves the run running (AC1)', async () => {
    const w = await world()
    const tasksBefore = await db().selectFrom('tasks').select('id').execute()
    const out = await propose(w, { bearing_md: 'came up while building' })
    expect(out.isError).toBe(false)
    expect(out.text).toContain('owner settles it on the card')
    const saved = await proposals(w.runId)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ number: 1, outcome: null, related: false, approval_id: null })
    expect(await db().selectFrom('tasks').select('id').execute()).toHaveLength(tasksBefore.length)
    const phase = await db()
      .selectFrom('phases')
      .select('status')
      .where('id', '=', w.phaseId)
      .executeTakeFirstOrThrow()
    expect(phase.status).toBe('running')
    const [event] = await events(w.runId)
    expect(event).toMatchObject({ agent: 'builder' })
    expect(event?.payload).toMatchObject({ declared: true, summary: 'Proposed: A finding' })
  })

  it('saves an improvement and a finding with their kinds (AC1)', async () => {
    const w = await world()
    const idea = await propose(w, {
      title: 'An idea',
      kind: 'improvement',
      description_md: IMPROVEMENT_DESCRIPTION,
    })
    expect(idea.isError).toBe(false)
    expect((await propose(w, { title: 'A defect' })).isError).toBe(false)
    const phase = await db()
      .selectFrom('phases')
      .select('status')
      .where('id', '=', w.phaseId)
      .executeTakeFirstOrThrow()
    expect(phase.status).toBe('running')
    const listed = JSON.parse((await w.call('list_proposals')).text) as {
      title: string
      kind: string
    }[]
    expect(listed.map((p) => [p.title, p.kind])).toEqual([
      ['An idea', 'improvement'],
      ['A defect', 'finding'],
    ])
  })

  const badKinds: { name: string; args: Record<string, unknown> }[] = [
    { name: 'no kind', args: { kind: undefined } },
    { name: 'kind idea', args: { kind: 'idea' } },
  ]
  it.each(badKinds)('refuses $name, naming both kinds (AC2)', async ({ args }) => {
    const w = await world()
    const out = await propose(w, args)
    expect(out.isError).toBe(true)
    expect(out.text).toContain('finding')
    expect(out.text).toContain('improvement')
    expect(await proposals(w.runId)).toHaveLength(0)
  })

  it('refuses an improvement lacking its labels, naming the form (AC3)', async () => {
    const w = await world()
    const out = await propose(w, { kind: 'improvement' })
    expect(out.isError).toBe(true)
    expect(out.text).toContain('Idea, Benefit')
    expect(out.text).toContain('**Where:** …, **Found:** …, **Idea:** …, **Benefit:** …')
    const reverse = await propose(w, { description_md: IMPROVEMENT_DESCRIPTION })
    expect(reverse.isError).toBe(true)
    expect(reverse.text).toContain('Problem, Impact')
    expect(await proposals(w.runId)).toHaveLength(0)
  })

  const phases: { phase: 'spec' | 'plan' | 'build' | 'verify'; kind?: 'spec' }[] = [
    { phase: 'spec', kind: 'spec' },
    { phase: 'plan' },
    { phase: 'build' },
    { phase: 'verify' },
  ]
  it.each(phases)('refuses a related improvement in $phase (AC4)', async ({ phase, kind }) => {
    const w = await world({ phase, ...(kind === undefined ? {} : { kind }) })
    const out = await propose(w, {
      kind: 'improvement',
      description_md: IMPROVEMENT_DESCRIPTION,
      related: true,
      bearing_md: 'it blocks',
    })
    expect(out.isError).toBe(true)
    expect(out.text).toContain('always unrelated')
    expect(await proposals(w.runId)).toHaveLength(0)
    expect(await db().selectFrom('approval_requests').select('id').execute()).toHaveLength(0)
    const run = await db()
      .selectFrom('runs')
      .select('status')
      .where('id', '=', w.runId)
      .executeTakeFirstOrThrow()
    expect(run.status).toBe('running')
  })

  it('refuses an improvement with a workaround', async () => {
    const w = await world()
    const out = await propose(w, {
      kind: 'improvement',
      description_md: IMPROVEMENT_DESCRIPTION,
      workaround_md: 'w',
    })
    expect(out.isError).toBe(true)
    expect(await proposals(w.runId)).toHaveLength(0)
  })

  it('shares the cap of ten between the kinds (AC6)', async () => {
    const w = await world()
    for (let i = 1; i <= 10; i++)
      await db()
        .insertInto('proposals')
        .values({
          run_id: w.runId,
          phase_id: w.phaseId,
          task_id: w.taskId,
          project_id: w.projectId,
          number: i,
          title: `T${i}`,
          description_md: 'd',
          related: false,
          kind: i === 10 ? 'improvement' : 'finding',
        })
        .execute()
    for (const args of [
      { title: 'Eleventh finding' },
      {
        title: 'Eleventh idea',
        kind: 'improvement',
        description_md: IMPROVEMENT_DESCRIPTION,
      },
    ]) {
      const out = await propose(w, args)
      expect(out.isError).toBe(true)
      expect(out.text).toContain('cap of 10')
      expect(out.text).toContain('findings and improvements')
    }
    expect(await proposals(w.runId)).toHaveLength(10)
  })

  const projects: { project: string; ok: boolean }[] = [
    { project: 'AIDP', ok: true },
    { project: 'chr', ok: true },
    { project: 'ZLR', ok: true },
    { project: 'ZLC', ok: false },
    { project: 'NOPE', ok: false },
  ]
  it.each(projects)('project $project (AC2)', async ({ project, ok }) => {
    const w = await world()
    const out = await propose(w, { project })
    expect(out.isError).toBe(!ok)
    expect(await proposals(w.runId)).toHaveLength(ok ? 1 : 0)
    if (!ok) {
      expect(out.text).toContain(project.toUpperCase())
      expect(out.text).toContain('AIDP, CHR, ZLR')
    }
  })

  it('reads the links when the call is made (AC3)', async () => {
    const w = await world()
    await db()
      .insertInto('project_links')
      .values({ project_id: w.projectId, linked_project_id: w.zlc.id, note: 'new' })
      .execute()
    expect((await propose(w, { project: 'ZLC' })).isError).toBe(false)
  })

  const titles: { name: string; title: string; stored?: string; names?: string }[] = [
    { name: 'empty', title: '', names: 'title' },
    { name: 'spaces', title: '   ', names: 'title' },
    { name: '201 characters', title: 'a'.repeat(201), names: 'title' },
    { name: '200 characters', title: 'a'.repeat(200), stored: 'a'.repeat(200) },
    { name: 'padded 200', title: `  ${'a'.repeat(200)}`, stored: 'a'.repeat(200) },
    { name: 'padded', title: '  A title  ', stored: 'A title' },
  ]
  it.each(titles)('title $name (AC4)', async ({ title, stored, names }) => {
    const w = await world()
    const out = await propose(w, { title })
    if (stored === undefined) {
      expect(out.isError).toBe(true)
      expect(out.text).toContain(names)
    } else {
      expect(out.isError).toBe(false)
      expect((await proposals(w.runId))[0]?.title).toBe(stored)
    }
  })

  it('refuses a description without a label, giving the form (AC5)', async () => {
    const w = await world()
    const out = await propose(w, { description_md: '**Where:** x\n**Found:** y\n**Problem:** z' })
    expect(out.isError).toBe(true)
    expect(out.text).toContain('Impact')
    expect(out.text).toContain('**Where:** …')
    expect(await proposals(w.runId)).toHaveLength(0)
  })

  it('refuses a description past the limit with the proposed-by line (AC7)', async () => {
    const w = await world()
    const out = await propose(w, {
      description_md: `${GOOD_DESCRIPTION}\n${'x'.repeat(100_000 - GOOD_DESCRIPTION.length - 1)}`,
    })
    expect(out.isError).toBe(true)
    expect(out.text).toContain('description_md')
    expect(await proposals(w.runId)).toHaveLength(0)
  })

  describe('duplicates (AC6)', () => {
    const query = '  radio CANNOT be unticked '
    interface Row {
      name: string
      seed: (w: World) => Promise<void>
      refused: string[] | null
    }
    const otherProposal = async (
      w: World,
      kind: 'delivery' | 'spec',
      number: number,
      outcome: 'dismiss' | null,
      own: boolean,
    ) => {
      let runId = w.runId
      let taskId = w.taskId
      let phaseId = w.phaseId
      if (!own) {
        const other = await seedRunningRun(db(), { projectId: w.projectId, number: 60 })
        await db().updateTable('runs').set({ kind, number }).where('id', '=', other.runId).execute()
        runId = other.runId
        taskId = other.taskId
        phaseId = other.phaseId
      }
      await db()
        .insertInto('proposals')
        .values({
          run_id: runId,
          phase_id: phaseId,
          task_id: taskId,
          project_id: w.projectId,
          number: own ? 1 : 1,
          title: 'Radio cannot be unticked',
          description_md: GOOD_DESCRIPTION,
          related: false,
          outcome,
          settled_at: outcome === null ? null : new Date(),
        })
        .execute()
    }
    const rows: Row[] = [
      {
        name: 'a done task',
        seed: async (w) => void (await addTask(w.projectId, 7, 'Radio cannot be unticked')),
        refused: ['AIDP-7', 'done'],
      },
      {
        name: 'the same title elsewhere',
        seed: async (w) => void (await addTask(w.zlr.id, 1, 'Radio cannot be unticked')),
        refused: null,
      },
      {
        name: 'a dismissed proposal of this run',
        seed: (w) => otherProposal(w, 'delivery', 2, 'dismiss', true),
        refused: ['Run 2', 'dismissed'],
      },
      {
        name: 'an open proposal of another run',
        seed: (w) => otherProposal(w, 'delivery', 1, null, false),
        refused: ['AIDP-60, Run 1', 'open'],
      },
      {
        name: 'an open proposal of a draft',
        seed: (w) => otherProposal(w, 'spec', 1, null, false),
        refused: ['AIDP-60, Draft 1'],
      },
      {
        name: 'a dismissed proposal of another run',
        seed: (w) => otherProposal(w, 'delivery', 1, 'dismiss', false),
        refused: null,
      },
    ]
    it.each(rows)('$name', async ({ seed, refused }) => {
      const w = await world()
      await seed(w)
      const out = await propose(w, { title: query })
      expect(out.isError).toBe(refused !== null)
      for (const part of refused ?? []) expect(out.text).toContain(part)
    })
  })

  describe('refusals (AC8)', () => {
    interface Row {
      name: string
      options?: Parameters<typeof world>[0]
      args?: Record<string, unknown>
      prepare?: (w: World) => Promise<void>
      refused: string | null
      bearing?: null
    }
    const rows: Row[] = [
      {
        name: 'no running phase',
        prepare: async (w) =>
          void (await db()
            .updateTable('phases')
            .set({ status: 'succeeded' })
            .where('id', '=', w.phaseId)
            .execute()),
        refused: 'phase',
      },
      { name: 'a title run', options: { kind: 'title' }, refused: 'title run' },
      { name: 'a rephrase run', options: { kind: 'rephrase' }, refused: 'rephrase run' },
      { name: 'a help phase', options: { phase: 'help' }, refused: 'phase' },
      {
        name: 'build related',
        args: { related: true, bearing_md: 'b' },
        refused: 'request_approval',
      },
      {
        name: 'verify related',
        options: { phase: 'verify' },
        args: { related: true, bearing_md: 'b' },
        refused: 'related',
      },
      {
        name: 'spec related without bearing',
        options: { phase: 'spec', kind: 'spec' },
        args: { related: true },
        refused: 'bearing_md',
      },
      {
        name: 'plan related blank bearing',
        options: { phase: 'plan' },
        args: { related: true, bearing_md: '   ' },
        refused: 'bearing_md',
      },
      { name: 'a long bearing', args: { bearing_md: 'a'.repeat(2001) }, refused: 'bearing_md' },
      {
        name: 'plan unrelated workaround',
        options: { phase: 'plan' },
        args: { workaround_md: 'w' },
        refused: 'workaround_md',
      },
      { name: 'unrelated, no bearing', refused: null },
      { name: 'unrelated, blank bearing', args: { bearing_md: '   ' }, refused: null },
    ]
    it.each(rows)('$name', async ({ options, args, prepare, refused }) => {
      const w = await world(options)
      await prepare?.(w)
      const out = await propose(w, args)
      expect(out.isError).toBe(refused !== null)
      if (refused !== null) {
        expect(out.text).toContain(refused)
        expect(await proposals(w.runId)).toHaveLength(0)
        expect(await events(w.runId)).toHaveLength(0)
      } else {
        expect((await proposals(w.runId))[0]?.bearing_md).toBeNull()
      }
    })
  })

  it('is not a tool of a helper (AC9)', async () => {
    const w = await world()
    const helper = await toolsFor(w.taskId, w.runId, undefined, crypto.randomUUID())
    for (const name of ['propose_task', 'list_proposals']) {
      const out = await helper(name, { project: 'AIDP' })
      expect(out.isError).toBe(true)
    }
    expect(await proposals(w.runId)).toHaveLength(0)
  })

  it('stops at the cap of ten, dismissed ones counted (AC10)', async () => {
    const w = await world()
    for (let i = 1; i <= 10; i++) {
      await db()
        .insertInto('proposals')
        .values({
          run_id: w.runId,
          phase_id: w.phaseId,
          task_id: w.taskId,
          project_id: w.projectId,
          number: i,
          title: `T${i}`,
          description_md: 'd',
          related: false,
          ...(i <= 3 ? { outcome: 'dismiss' as const, settled_at: new Date() } : {}),
        })
        .execute()
    }
    const out = await propose(w, { title: 'Eleventh' })
    expect(out.isError).toBe(true)
    expect(out.text).toContain('cap of 10')
    expect(out.text).toContain('findings and improvements')
    expect(await proposals(w.runId)).toHaveLength(10)
  })

  it('lets one of two concurrent calls through at nine (AC11)', async () => {
    const w = await world()
    for (let i = 1; i <= 9; i++)
      await db()
        .insertInto('proposals')
        .values({
          run_id: w.runId,
          phase_id: w.phaseId,
          task_id: w.taskId,
          project_id: w.projectId,
          number: i,
          title: `T${i}`,
          description_md: 'd',
          related: false,
        })
        .execute()
    const outs = await Promise.all([propose(w, { title: 'One' }), propose(w, { title: 'Two' })])
    expect(outs.filter((o) => !o.isError)).toHaveLength(1)
    expect(await proposals(w.runId)).toHaveLength(10)
  })

  it('saves one of two concurrent calls with one title (AC12)', async () => {
    const w = await world()
    const outs = await Promise.all([propose(w, { title: 'Same' }), propose(w, { title: 'same' })])
    expect(outs.filter((o) => !o.isError)).toHaveLength(1)
    expect(await proposals(w.runId)).toHaveLength(1)
  })

  it('pauses the run for a related proposal and refuses a second (AC14)', async () => {
    const w = await world({ phase: 'spec', kind: 'spec' })
    await db()
      .updateTable('tasks')
      .set({ state: 'spec_draft' })
      .where('id', '=', w.taskId)
      .execute()
    const out = await propose(w, { related: true, bearing_md: 'it blocks', workaround_md: 'do x' })
    expect(out).toEqual({ isError: false, text: PAUSED_REPLY })
    const approval = await db()
      .selectFrom('approval_requests')
      .selectAll()
      .where('run_id', '=', w.runId)
      .executeTakeFirstOrThrow()
    expect(approval).toMatchObject({ kind: 'proposal', question: 'A finding', status: 'open' })
    const task = await db()
      .selectFrom('tasks')
      .select('state')
      .where('id', '=', w.taskId)
      .executeTakeFirstOrThrow()
    expect(task.state).toBe('needs_approval')
    const run = await db()
      .selectFrom('runs')
      .select('status')
      .where('id', '=', w.runId)
      .executeTakeFirstOrThrow()
    expect(run.status).toBe('paused')
    for (const second of [
      await propose(w, { title: 'Other', related: true, bearing_md: 'b' }),
      await w.call('request_approval', { question: 'Q?' }),
    ]) {
      expect(second.isError).toBe(true)
      expect(second.text).toContain('already waiting')
    }
    expect(await proposals(w.runId)).toHaveLength(1)
  })
})

describe('the platforms of a proposal', () => {
  it('are stored in their order without duplicates, and empty when left out', async () => {
    const w = await world()
    const marked = await propose(w, { title: 'Marked', platforms: ['macos', 'windows', 'macos'] })
    expect(marked.isError).toBe(false)
    expect((await propose(w, { title: 'Plain' })).isError).toBe(false)
    expect((await proposals(w.runId)).map((p) => [p.title, p.platforms])).toEqual([
      ['Marked', ['windows', 'macos']],
      ['Plain', []],
    ])
  })

  it('outside the three are refused, naming them, with nothing saved or paused', async () => {
    const w = await world({ phase: 'spec', kind: 'spec' })
    await db()
      .updateTable('tasks')
      .set({ state: 'spec_draft' })
      .where('id', '=', w.taskId)
      .execute()
    const out = await propose(w, { related: true, bearing_md: 'it blocks', platforms: ['linux'] })
    expect(out.isError).toBe(true)
    for (const value of ['windows', 'macos', 'ubuntu']) expect(out.text).toContain(value)
    expect(await proposals(w.runId)).toHaveLength(0)
    expect(await db().selectFrom('approval_requests').select('id').execute()).toHaveLength(0)
    const run = await db()
      .selectFrom('runs')
      .select('status')
      .where('id', '=', w.runId)
      .executeTakeFirstOrThrow()
    expect(run.status).toBe('running')
  })

  it('are returned by the proposals endpoint and by list_proposals', async () => {
    const w = await world()
    expect((await propose(w, { platforms: ['ubuntu'] })).isError).toBe(false)
    const http = await app.inject({ method: 'GET', url: `/api/tasks/${w.taskId}/proposals` })
    expect(http.json()).toMatchObject([{ platforms: ['ubuntu'] }])
    expect(JSON.parse((await w.call('list_proposals')).text)).toMatchObject([
      { platforms: ['ubuntu'] },
    ])
  })

  const settlements: { variant: 'file' | 'workaround'; related: boolean }[] = [
    { variant: 'file', related: false },
    { variant: 'workaround', related: true },
  ]
  it.each(settlements)('are copied to the task filed by $variant', async ({ variant, related }) => {
    const w = related ? await world({ phase: 'spec', kind: 'spec' }) : await world()
    if (related)
      await db()
        .updateTable('tasks')
        .set({ state: 'spec_draft' })
        .where('id', '=', w.taskId)
        .execute()
    const out = await propose(w, {
      platforms: ['windows'],
      ...(related ? { related: true, bearing_md: 'it blocks', workaround_md: 'do x' } : {}),
    })
    expect(out.isError).toBe(false)
    const { id } = await db()
      .selectFrom('proposals')
      .select('id')
      .where('run_id', '=', w.runId)
      .executeTakeFirstOrThrow()
    const settled = await app.inject({
      method: 'POST',
      url: `/api/tasks/${w.taskId}/proposals/${id}/settle`,
      payload: { variant },
    })
    expect(settled.statusCode).toBe(200)
    const filed = await app.inject({
      method: 'GET',
      url: `/api/tasks/${settled.json().filed_task.id}`,
    })
    expect(filed.json().platforms).toEqual(['windows'])
  })
})

describe('list_proposals', () => {
  it('equals the HTTP body, newest run first (AC24, AC25)', async () => {
    const w = await world()
    expect(JSON.parse((await w.call('list_proposals')).text)).toEqual([])
    await propose(w, { title: 'First' })
    await propose(w, { title: 'Second' })
    const http = await app.inject({ method: 'GET', url: `/api/tasks/${w.taskId}/proposals` })
    expect(http.statusCode).toBe(200)
    const listed = JSON.parse((await w.call('list_proposals')).text) as {
      title: string
      run: object
      offered: string[]
    }[]
    expect(listed).toEqual(http.json())
    expect(listed.map((p) => p.title)).toEqual(['First', 'Second'])
    expect(listed[0]).toMatchObject({
      run: { kind: 'delivery', number: 2 },
      offered: ['file', 'dismiss'],
    })
    const missing = await app.inject({
      method: 'GET',
      url: `/api/tasks/${crypto.randomUUID()}/proposals`,
    })
    expect(missing.statusCode).toBe(404)
  })
})

describe('the advise helper (AC30)', () => {
  it('reads the proposal and saves an offered variant', async () => {
    const w = await world()
    await propose(w, {
      title: 'Radio cannot be unticked',
      kind: 'improvement',
      description_md: IMPROVEMENT_DESCRIPTION,
    })
    const proposal = await db()
      .selectFrom('proposals')
      .select('id')
      .where('run_id', '=', w.runId)
      .executeTakeFirstOrThrow()
    const helpRun = await db()
      .insertInto('runs')
      .values({ task_id: w.taskId, kind: 'help', number: 1, status: 'running' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const help = await db()
      .insertInto('helps')
      .values({
        run_id: helpRun.id,
        approval_id: null,
        decision: 'proposal',
        subject: JSON.stringify({ proposal_id: proposal.id }),
        question_index: null,
        mode: 'advise',
        status: 'running',
        result: null,
        reason: null,
        phase_id: null,
        runner_id: null,
        started_at: new Date(),
        ended_at: null,
        last_heartbeat_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const call = await toolsFor(w.taskId, helpRun.id, undefined, help.id)
    const decision = JSON.parse((await call('get_decision')).text)
    expect(decision.proposal).toMatchObject({
      title: 'Radio cannot be unticked',
      kind: 'improvement',
      offered: ['file', 'dismiss'],
    })
    expect(decision.offered).toEqual(['file', 'dismiss'])
    const record = JSON.parse((await call('get_phase_record')).text)
    expect(JSON.stringify(record.entries)).toContain('Proposed: Radio cannot be unticked')
    const rows: { args: Record<string, unknown>; names: string | null }[] = [
      { args: { variant: 'workaround', reasoning: 'r', unsure: 'u' }, names: 'variant' },
      { args: { variant: 'file', unsure: 'u' }, names: 'reasoning' },
      { args: { reasoning: 'r', unsure: 'u' }, names: 'variant' },
      { args: { variant: 'dismiss', reasoning: 'r', unsure: 'u' }, names: null },
    ]
    for (const row of rows) {
      const out = await call('save_help_result', row.args)
      expect(out.isError).toBe(row.names !== null)
      if (row.names !== null) expect(out.text).toContain(row.names)
    }
    const saved = await db()
      .selectFrom('helps')
      .select(['status', 'result'])
      .where('id', '=', help.id)
      .executeTakeFirstOrThrow()
    expect(saved).toMatchObject({
      status: 'succeeded',
      result: { mode: 'advise', variant: 'dismiss' },
    })
  })
})
