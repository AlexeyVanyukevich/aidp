import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import {
  GOOD_DESCRIPTION,
  IMPROVEMENT_DESCRIPTION,
  addIdeasRun,
  ideasWorld,
  seedIdea,
  toolNames,
  type IdeasWorld,
} from './ideas-world.js'
import { addTask, propose, world } from './proposal-world.js'

beforeEach(resetDb)
afterAll(closeTestDb)
const db = () => getTestDb()

const idea = (w: IdeasWorld, overrides: Record<string, unknown> = {}) =>
  w.call('propose_task', {
    project: 'ask',
    title: 'Cache the plan',
    kind: 'improvement',
    description_md: IMPROVEMENT_DESCRIPTION,
    related: false,
    ...overrides,
  })
const saved = async () => (await db().selectFrom('proposals').select('id').execute()).length

describe('the tools of an ideas run (AC9)', () => {
  it('lists exactly the reading tools, propose_task, list_proposals and log_step', async () => {
    const w = await ideasWorld()
    expect(await toolNames(w.runId, w.project.id)).toEqual([
      'list_projects',
      'list_proposals',
      'list_tasks',
      'log_step',
      'propose_task',
      'read_task',
    ])
  })
})

describe('propose_task on an ideas run (AC12)', () => {
  const rows: { name: string; args: Record<string, unknown>; ok: boolean; says?: string }[] = [
    { name: 'an improvement for the project', args: {}, ok: true },
    {
      name: 'a finding for the project',
      args: { kind: 'finding', description_md: GOOD_DESCRIPTION, title: 'F' },
      ok: true,
    },
    { name: 'a linked project', args: { project: 'LNK' }, ok: true },
    {
      name: 'a project it does not link to',
      args: { project: 'OTH' },
      ok: false,
      says: 'not a project',
    },
    {
      name: 'related: true',
      args: { kind: 'finding', description_md: GOOD_DESCRIPTION, related: true, bearing_md: 'b' },
      ok: false,
      says: 'related must be false',
    },
    { name: 'workaround_md', args: { workaround_md: 'w' }, ok: false, says: 'workaround_md' },
    {
      name: 'a title of 201 characters',
      args: { title: 'x'.repeat(201) },
      ok: false,
      says: 'title',
    },
    {
      name: 'a description without the labels',
      args: { description_md: 'plain' },
      ok: false,
      says: 'lacks',
    },
    { name: 'a bearing note', args: { bearing_md: 'it came up reading' }, ok: true },
  ]
  it.each(rows)('$name', async (row) => {
    const w = await ideasWorld()
    const out = await idea(w, row.args)
    expect(out.isError).toBe(!row.ok)
    if (row.says !== undefined) expect(out.text).toContain(row.says)
    expect(await saved()).toBe(row.ok ? 1 : 0)
    if (row.ok) {
      expect(
        await db().selectFrom('proposals').selectAll().executeTakeFirstOrThrow(),
      ).toMatchObject({
        task_id: null,
        approval_id: null,
        related: false,
      })
    }
  })

  it('refuses a phase that is not the ideas phase', async () => {
    const w = await ideasWorld()
    await db().updateTable('phases').set({ status: 'succeeded' }).execute()
    const out = await idea(w)
    expect(out.isError).toBe(true)
    expect(await saved()).toBe(0)
  })

  it('refuses the eleventh with the cap reply', async () => {
    const w = await ideasWorld()
    for (let n = 1; n <= 10; n++)
      expect((await idea(w, { title: `Idea ${n}` })).isError).toBe(false)
    const out = await idea(w, { title: 'Idea 11' })
    expect(out.isError).toBe(true)
    expect(out.text).toContain('at most 10')
    expect(await saved()).toBe(10)
  })
})

describe('the duplicate-title check (AC13)', () => {
  /** A token of each kind, the project it proposes to, and a call that proposes the title. */
  const make = async (kind: 'ideas' | 'delivery') => {
    if (kind === 'ideas') {
      const w = await ideasWorld()
      return {
        projectId: w.project.id,
        key: 'ask',
        propose: (title: string) => idea(w, { title }),
      }
    }
    const w = await world()
    return {
      projectId: w.projectId,
      key: 'aidp',
      propose: (title: string) => propose(w, { title }),
    }
  }

  it.each(['ideas', 'delivery'] as const)(
    'on a %s token refuses a task title and an own proposal',
    async (kind) => {
      const m = await make(kind)
      await addTask(m.projectId, 3, '  Existing Title ', 'done')
      const clash = await m.propose('existing title')
      expect(clash.isError).toBe(true)
      expect(clash.text).toMatch(/-3 \(done\)/)
      expect((await m.propose('First')).isError).toBe(false)
      const own = await m.propose(' FIRST ')
      expect(own.isError).toBe(true)
      expect(own.text).toContain('already has this title')
    },
  )

  it.each(['ideas', 'delivery'] as const)(
    'on a %s token refuses an open idea of the project, and accepts it once dismissed',
    async (kind) => {
      const m = await make(kind)
      const earlier = await addIdeasRun(m.projectId, { number: 2, status: 'succeeded' })
      const id = await seedIdea(
        { project: { id: m.projectId }, runId: earlier.runId, phaseId: earlier.phaseId },
        { title: 'Open idea', number: 3 },
      )
      const refused = await m.propose(' open IDEA ')
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain('Ideas run 2')
      expect(await saved()).toBe(1)
      await db()
        .updateTable('proposals')
        .set({ outcome: 'dismiss', settled_at: new Date() })
        .where('id', '=', id)
        .execute()
      expect((await m.propose(' open IDEA ')).isError).toBe(false)
    },
  )
})

describe('list_proposals on an ideas run (AC14)', () => {
  it('returns every idea of the project with its outcome, dismissed ones included', async () => {
    const w = await ideasWorld({ status: 'running' })
    await seedIdea(w, { title: 'Open', number: 1 })
    await seedIdea(w, { title: 'Dismissed', number: 2, outcome: 'dismiss' })
    const task = await addTask(w.project.id, 4, 'Filed', 'backlog')
    await seedIdea(w, { title: 'Filed', number: 3, outcome: 'file', filedTaskId: task.id })
    const out = await w.call('list_proposals')
    const list = JSON.parse(out.text) as {
      title: string
      outcome: string | null
      kind: string
      project: string
      platforms: unknown
      filed_task: { key: string } | null
    }[]
    expect(list.map((i) => [i.title, i.outcome])).toEqual([
      ['Open', null],
      ['Dismissed', 'dismiss'],
      ['Filed', 'file'],
    ])
    expect(list[0]).toMatchObject({ kind: 'improvement', project: 'ASK', platforms: [] })
    expect(list[2]!.filed_task!.key).toBe('ASK-4')
  })

  it('returns only the task’s proposals on a delivery run’s token', async () => {
    const w = await world()
    expect((await propose(w, { title: 'Mine' })).isError).toBe(false)
    const ideas = await addIdeasRun(w.projectId, { number: 2, status: 'succeeded' })
    await seedIdea(
      { project: { id: w.projectId }, ...ideas },
      { title: 'An idea of the project', number: 1 },
    )
    const out = JSON.parse((await w.call('list_proposals')).text) as { title: string }[]
    expect(out.map((p) => p.title)).toEqual(['Mine'])
  })
})
