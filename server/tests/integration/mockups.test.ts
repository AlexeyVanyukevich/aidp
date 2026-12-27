import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { BoardMessage } from '../../src/shared/bus.js'
import {
  addMember,
  buildTestApp,
  closeTestDb,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { addMockupRun, mockupsProject, seedKits, seedMockup } from './mockups-world.js'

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
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, key = 'ASK') =>
  app.inject({ method, url: `/api/projects/${key}${url}`, ...(payload ? { payload } : {}) })
const count = async (table: 'runs' | 'mockups' | 'mockup_rounds') =>
  Number(
    (
      await db()
        .selectFrom(table)
        .select((eb) => eb.fn.countAll().as('n'))
        .executeTakeFirstOrThrow()
    ).n,
  )
const settleBus = () => new Promise((done) => setTimeout(done, 150))

describe('POST kit-suggestions (AC3, AC4)', () => {
  const rows: { name: string; body: object; status: number; note?: string | null }[] = [
    { name: 'a note of 1,001 characters', body: { note: 'x'.repeat(1001) }, status: 400 },
    { name: 'a blank note', body: { note: '   ' }, status: 201, note: null },
    {
      name: 'a note is trimmed',
      body: { note: '  ' + 'x'.repeat(38) + '  ' },
      status: 201,
      note: 'x'.repeat(38),
    },
    { name: 'an extra field', body: { more: 1 }, status: 400 },
  ]
  it.each(rows)('$name', async (row) => {
    await mockupsProject()
    const response = await send('POST', '/kit-suggestions', row.body)
    expect(response.statusCode).toBe(row.status)
    if (row.status === 201) {
      const run = await db().selectFrom('runs').selectAll().executeTakeFirstOrThrow()
      expect(run.mockup_note).toBe(row.note)
      expect([run.kind, run.mockup_request, run.number]).toEqual(['mockup', 'kits', 1])
      expect(response.json()).toMatchObject({ number: 1, status: 'queued', request: 'kits' })
    } else {
      expect(await count('runs')).toBe(0)
      if (row.status === 400 && 'note' in row.body)
        expect(response.json().details.field).toBe('note')
    }
  })

  it('answers 404 for an unknown project', async () => {
    expect((await send('POST', '/kit-suggestions', {}, 'NOPE')).statusCode).toBe(404)
  })

  it('works for a project with no code, and reads its page', async () => {
    await mockupsProject()
    expect((await send('POST', '/kit-suggestions', {})).statusCode).toBe(201)
    await db().updateTable('runs').set({ status: 'failed' }).execute()
    expect((await send('POST', '/mockups', { brief: 'A page' })).statusCode).toBe(201)
    const page = (await send('GET', '/mockups')).json()
    expect(Object.keys(page).sort()).toEqual(['helps', 'kit', 'mockups', 'requests', 'suggestions'])
    expect(page.requests).toHaveLength(2)
    expect(page.mockups).toHaveLength(1)
  })
})

describe('one mockup run in flight (AC2)', () => {
  it('refuses a mockup while a kits run is queued, and creates nothing', async () => {
    const { project } = await mockupsProject()
    const runId = await addMockupRun(project.id, { request: 'kits' })
    const response = await send('POST', '/mockups', { brief: 'B' })
    expect(response.statusCode).toBe(409)
    expect(response.json().details).toMatchObject({ reason: 'in_flight', run: { id: runId } })
    expect(await count('runs')).toBe(1)
    expect(await count('mockups')).toBe(0)
    expect(await count('mockup_rounds')).toBe(0)
  })

  it('lets exactly one of simultaneous requests through', async () => {
    await mockupsProject()
    const results = await Promise.all([
      send('POST', '/mockups', { brief: 'one' }),
      send('POST', '/mockups', { brief: 'two' }),
      send('POST', '/kit-suggestions', {}),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409])
    for (const r of results.filter((x) => x.statusCode === 409))
      expect(r.json().details.reason).toBe('in_flight')
    expect(await count('runs')).toBe(1)
  })
})

describe('POST mockups (AC5, AC6)', () => {
  const longFirstLine = 'y'.repeat(120) + '\nsecond'
  const briefs: { name: string; brief: string; status: number }[] = [
    { name: 'empty', brief: '', status: 400 },
    { name: 'blank', brief: '   ', status: 400 },
    { name: '4,001 characters', brief: 'x'.repeat(4001), status: 400 },
    {
      name: '4,000 characters with a long first line',
      brief: longFirstLine + 'z'.repeat(4000 - longFirstLine.length),
      status: 201,
    },
  ]
  it.each(briefs)('a brief of $name', async (row) => {
    await mockupsProject()
    const response = await send('POST', '/mockups', { brief: row.brief })
    expect(response.statusCode).toBe(row.status)
    if (row.status === 400) {
      expect(response.json().details.field).toBe('brief')
      expect(await count('mockups')).toBe(0)
      return
    }
    const mockup = await db().selectFrom('mockups').selectAll().executeTakeFirstOrThrow()
    expect([mockup.number, mockup.state, mockup.title.length]).toEqual([1, 'open', 80])
    const run = await db().selectFrom('runs').selectAll().executeTakeFirstOrThrow()
    expect([run.mockup_request, run.status]).toEqual(['draw', 'queued'])
    const round = await db().selectFrom('mockup_rounds').selectAll().executeTakeFirstOrThrow()
    expect([round.number, round.run_id, run.mockup_round_id]).toEqual([1, run.id, round.id])
  })

  it('takes the kit from the choice, the remembered kit, or none', async () => {
    const { project, other } = await mockupsProject()
    const kits = await seedKits(project.id)
    const foreign = await seedKits(other.id, ['gamma'])
    await db()
      .updateTable('projects')
      .set({ mockup_kit: JSON.stringify({ kind: 'plain' }) })
      .where('id', '=', project.id)
      .execute()
    const kitOf = async (body: object) => {
      await db()
        .updateTable('runs')
        .set({ status: 'failed', queued_at: null })
        .where('mockup_request', '=', 'draw')
        .execute()
      const response = await send('POST', '/mockups', { brief: 'B', ...body })
      if (response.statusCode !== 201) return response.statusCode
      return (
        await db()
          .selectFrom('mockups')
          .select('kit')
          .orderBy('number', 'desc')
          .executeTakeFirstOrThrow()
      ).kit
    }
    expect(await kitOf({})).toEqual({ kind: 'plain' })
    expect(await kitOf({ kit: { choice: 'plain' } })).toEqual({ kind: 'plain' })
    expect(await kitOf({ kit: { choice: 'auto' } })).toBeNull()
    expect(
      await kitOf({ kit: { choice: 'suggestion', suggestion_id: kits.ids[0] } }),
    ).toMatchObject({
      kind: 'kit',
      name: 'alpha',
      version: '1.0.0',
      deprecated: 'no',
    })
    expect(await kitOf({ kit: { choice: 'suggestion', suggestion_id: foreign.ids[0] } })).toBe(409)
  })
})

describe('PUT mockup-kit (AC7)', () => {
  it('stores a copy, stays after a newer run, and auto clears it', async () => {
    const { project } = await mockupsProject()
    const kits = await seedKits(project.id)
    const put = (body: object) => send('PUT', '/mockup-kit', body)
    expect((await put({ choice: 'suggestion', suggestion_id: kits.ids[0] })).statusCode).toBe(200)
    await db().deleteFrom('kit_suggestions').execute()
    const page = (await send('GET', '/mockups')).json()
    expect(page.kit).toMatchObject({ kind: 'kit', name: 'alpha' })
    expect(page.suggestions).toEqual([])
    const missing = await put({ choice: 'suggestion' })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().details.field).toBe('suggestion_id')
    expect((await put({ choice: 'plain' })).json().kit).toEqual({ kind: 'plain' })
    expect((await put({ choice: 'auto' })).json().kit).toBeNull()
    expect((await send('GET', '/mockups')).json().kit).toBeNull()
  })
})

describe('rounds (AC8, AC9)', () => {
  it('validates, bases on the pick, and accepts a Round 12', async () => {
    const { project } = await mockupsProject()
    const m = await seedMockup(project.id)
    const other = await seedMockup(project.id, { number: 2 })
    const [a, b] = m.rounds[0]!.variantIds
    await send('POST', '/mockups/1/pick', { variant_id: a })
    const round = (body: object, number = 1) => send('POST', `/mockups/${number}/rounds`, body)
    const long = await round({ note: 'x'.repeat(4001) })
    expect([long.statusCode, long.json().details.field]).toEqual([400, 'note'])
    expect(
      (await round({ note: 'n', variant_id: other.rounds[0]!.variantIds[0] })).statusCode,
    ).toBe(404)
    await db()
      .updateTable('runs')
      .set({ status: 'running' })
      .where('id', '=', m.rounds[0]!.runId)
      .execute()
    const busy = await round({ note: 'n' })
    expect([busy.statusCode, busy.json().details.reason]).toEqual([409, 'in_flight'])
    await db()
      .updateTable('runs')
      .set({ status: 'succeeded' })
      .where('id', '=', m.rounds[0]!.runId)
      .execute()
    expect((await round({ note: '  change it  ', variant_id: b })).statusCode).toBe(201)
    const second = await db()
      .selectFrom('mockup_rounds')
      .selectAll()
      .where('mockup_id', '=', m.id)
      .where('number', '=', 2)
      .executeTakeFirstOrThrow()
    expect([second.note, second.based_on_variant_id]).toEqual(['change it', b])
    await db()
      .deleteFrom('runs')
      .where('mockup_request', '=', 'draw')
      .where('status', '=', 'queued')
      .execute()
      .catch(() => undefined)
  })

  it('bases a round on the pick when no variant is named, and numbers rounds without a cap', async () => {
    const { project } = await mockupsProject()
    const rounds = Array.from({ length: 11 }, () => ({
      status: 'succeeded' as const,
      labels: ['A'],
    }))
    const m = await seedMockup(project.id, { rounds })
    const pick = m.rounds[10]!.variantIds[0]!
    await send('POST', '/mockups/1/pick', { variant_id: pick })
    expect((await send('POST', '/mockups/1/rounds', { note: 'again' })).statusCode).toBe(201)
    const last = await db()
      .selectFrom('mockup_rounds')
      .selectAll()
      .where('mockup_id', '=', m.id)
      .orderBy('number', 'desc')
      .executeTakeFirstOrThrow()
    expect([last.number, last.based_on_variant_id]).toEqual([12, pick])
  })

  it('refuses with no pick when a variant exists, and redraws when none does', async () => {
    const { project } = await mockupsProject()
    await seedMockup(project.id)
    const refused = await send('POST', '/mockups/1/rounds', { note: 'n' })
    expect([refused.statusCode, refused.json().details.reason]).toEqual([409, 'no_pick'])
    await seedMockup(project.id, { number: 2, rounds: [{ status: 'failed', labels: [] }] })
    const accepted = await send('POST', '/mockups/2/rounds', { note: 'n' })
    expect(accepted.statusCode).toBe(201)
    const round = await db()
      .selectFrom('mockup_rounds')
      .innerJoin('mockups', 'mockups.id', 'mockup_rounds.mockup_id')
      .select(['mockup_rounds.number', 'mockup_rounds.based_on_variant_id'])
      .where('mockups.number', '=', 2)
      .orderBy('mockup_rounds.number', 'desc')
      .executeTakeFirstOrThrow()
    expect([round.number, round.based_on_variant_id]).toEqual([2, null])
  })
})

describe('pick and settle (AC10, AC11, AC12)', () => {
  it('replaces a pick, refuses a foreign variant and a settled mockup', async () => {
    const { project } = await mockupsProject()
    const m = await seedMockup(project.id, {
      rounds: [
        { status: 'succeeded', labels: ['A'] },
        { status: 'succeeded', labels: ['B'] },
      ],
    })
    const foreign = await seedMockup(project.id, { number: 2 })
    const pick = (id: string) => send('POST', '/mockups/1/pick', { variant_id: id })
    await pick(m.rounds[0]!.variantIds[0]!)
    await pick(m.rounds[1]!.variantIds[0]!)
    expect((await send('GET', '/mockups/1')).json().picked_variant_id).toBe(
      m.rounds[1]!.variantIds[0],
    )
    expect((await pick(foreign.rounds[0]!.variantIds[0]!)).statusCode).toBe(404)
    expect((await send('POST', '/mockups/1/settle', { outcome: 'dismiss' })).statusCode).toBe(200)
    expect((await pick(m.rounds[0]!.variantIds[0]!)).statusCode).toBe(409)
  })

  it('files one task at the bottom of the Backlog with the provenance line', async () => {
    const { project } = await mockupsProject()
    const m = await seedMockup(project.id, { kit: { kind: 'plain' } })
    const settle = (outcome: string, number = 1) =>
      send('POST', `/mockups/${number}/settle`, { outcome })
    const none = await settle('file')
    expect([none.statusCode, none.json().details.reason]).toEqual([409, 'no_pick'])
    await send('POST', '/mockups/1/pick', { variant_id: m.rounds[0]!.variantIds[1] })
    const filed = await settle('file')
    expect(filed.statusCode).toBe(200)
    const task = await db().selectFrom('tasks').selectAll().executeTakeFirstOrThrow()
    expect(filed.json().task).toBe(`ASK-${task.number}`)
    expect([task.title, task.state, task.mockup_id]).toEqual(['Mockup 1', 'backlog', m.id])
    expect(task.description_md).toBe(
      'A brief\n\nFiled from Mockup 1 of ASK, variant "B", kit plain HTML.',
    )
    expect((await send('GET', '/mockups')).json().mockups[0].filed_task).toBe(`ASK-${task.number}`)
    for (const outcome of ['file', 'dismiss'])
      expect((await settle(outcome)).json().details.reason).toBe('settled')
  })

  it('keeps a mockup open for rounds and refuses rounds on a dismissed one', async () => {
    const { project } = await mockupsProject()
    const kept = await seedMockup(project.id)
    const gone = await seedMockup(project.id, { number: 2 })
    await send('POST', '/mockups/1/pick', { variant_id: kept.rounds[0]!.variantIds[0] })
    await send('POST', '/mockups/2/pick', { variant_id: gone.rounds[0]!.variantIds[0] })
    expect((await send('POST', '/mockups/1/settle', { outcome: 'keep' })).json().state).toBe('kept')
    await send('POST', '/mockups/2/settle', { outcome: 'dismiss' })
    expect((await send('POST', '/mockups/1/rounds', { note: 'n' })).statusCode).toBe(201)
    const refused = await send('POST', '/mockups/2/rounds', { note: 'n' })
    expect([refused.statusCode, refused.json().details.reason]).toEqual([409, 'settled'])
  })
})

describe('reading (AC14)', () => {
  it('lists rounds without pages, and answers a variant with its page', async () => {
    const { project } = await mockupsProject()
    const m = await seedMockup(project.id, {
      rounds: [
        { status: 'succeeded', labels: ['A', 'B', 'C'] },
        { status: 'succeeded', labels: ['D', 'E', 'F'] },
      ],
    })
    const foreign = await seedMockup(project.id, { number: 2 })
    const detail = (await send('GET', '/mockups/1')).json()
    expect(detail.rounds).toHaveLength(2)
    for (const round of detail.rounds)
      for (const variant of round.variants) {
        expect(variant).not.toHaveProperty('html')
        expect(variant.characters).toBeGreaterThan(0)
      }
    const one = await send('GET', `/mockups/1/variants/${m.rounds[0]!.variantIds[0]}`)
    expect(one.json()).toMatchObject({ states: ['State'], kit_gaps: [], approximates: false })
    expect(one.json().html).toContain('<h1>Page</h1>')
    expect(
      (await send('GET', `/mockups/1/variants/${foreign.rounds[0]!.variantIds[0]}`)).statusCode,
    ).toBe(404)
  })
})

describe('hosted mode (AC13)', () => {
  let hosted: FastifyInstance
  beforeAll(async () => {
    hosted = await buildTestApp({ config: { authMode: 'hosted' } })
  })
  afterAll(async () => {
    await hosted.close()
  })

  it('answers a non-member 404 on every route, and a member as usual', async () => {
    const { project } = await mockupsProject()
    const m = await seedMockup(project.id)
    const member = await createUser('m@x.io')
    const stranger = await createUser('s@x.io')
    await addMember(project.id, member.id)
    const mine = await signIn(hosted, member.email)
    const theirs = await signIn(hosted, stranger.email)
    const variant = m.rounds[0]!.variantIds[0]
    const calls: [string, string, object?][] = [
      ['GET', '/mockups'],
      ['GET', '/mockups/1'],
      ['GET', `/mockups/1/variants/${variant}`],
      ['POST', '/kit-suggestions', {}],
      ['PUT', '/mockup-kit', { choice: 'plain' }],
      ['POST', '/mockups/1/pick', { variant_id: variant }],
      ['POST', '/mockups/1/rounds', { note: 'n' }],
      ['POST', '/mockups/1/settle', { outcome: 'keep' }],
      ['POST', '/mockups', { brief: 'B' }],
    ]
    for (const [method, path, payload] of calls) {
      const call = (cookie: string) =>
        hosted.inject({
          method: method as 'GET',
          url: `/api/projects/ASK${path}`,
          headers: { cookie },
          ...(payload ? { payload } : {}),
        })
      expect([path, (await call(theirs)).statusCode]).toEqual([path, 404])
      expect((await call(mine)).statusCode).toBeLessThan(300)
      await db().updateTable('runs').set({ status: 'failed', queued_at: null }).execute()
    }
  })
})

describe('the bus (AC15)', () => {
  it('publishes mockups.updated when a request is queued, a run ends and a pick is made', async () => {
    const { project } = await mockupsProject()
    const m = await seedMockup(project.id)
    const messages: BoardMessage[] = []
    const stop = app.bus.subscribe((message) => messages.push(message))
    const heard = () => messages.filter((x) => x.topic === 'mockups.updated')
    await send('POST', '/kit-suggestions', {})
    await settleBus()
    expect(heard()).toContainEqual({ topic: 'mockups.updated', key: 'ASK' })
    messages.length = 0
    await send('POST', '/mockups/1/pick', { variant_id: m.rounds[0]!.variantIds[0] })
    await settleBus()
    expect(heard()).toContainEqual({ topic: 'mockups.updated', key: 'ASK' })
    stop()
  })
})
