import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildTestApp, closeTestDb, getTestDb, resetDb, TEST_RUNNER_KEY } from './helpers.js'
import { toolsForProject } from './ideas-world.js'
import { mockupsProject, seedKits, seedMockup } from './mockups-world.js'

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
const body = { mode: 'advise' }
const pressMockup = (n: number, key = 'ASK') =>
  app.inject({ method: 'POST', url: `/api/projects/${key}/mockups/${n}/helps`, payload: body })
const pressKits = (n: number) =>
  app.inject({ method: 'POST', url: `/api/projects/ASK/kit-suggestions/${n}/helps`, payload: body })

async function claimed() {
  const claim = await app.inject({
    method: 'POST',
    url: '/api/runner/helps/claim',
    headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
    payload: { runner_id: 'r1', wait_ms: 0 },
  })
  const help = await db().selectFrom('helps').selectAll().executeTakeFirstOrThrow()
  return { work: claim.json().help, help }
}

describe('asking for help with a mockup (AC27)', () => {
  it('queues one help, and a second press answers it', async () => {
    const { project } = await mockupsProject()
    await seedMockup(project.id)
    const first = await pressMockup(1)
    expect(first.statusCode).toBe(201)
    expect(first.json()).toMatchObject({ decision: 'mockup', mode: 'advise', status: 'queued' })
    const again = await pressMockup(1)
    expect(again.json().id).toBe(first.json().id)
    expect(await db().selectFrom('helps').select('id').execute()).toHaveLength(1)
  })

  it.each([
    { name: 'a dismissed mockup', state: 'dismissed' as const, status: 'succeeded' as const },
    { name: 'a round in flight', state: 'open' as const, status: 'running' as const },
    { name: 'a failed round', state: 'open' as const, status: 'failed' as const },
  ])('is not offered for $name', async ({ state, status }) => {
    const { project } = await mockupsProject()
    await seedMockup(project.id, { state, rounds: [{ status, labels: ['A', 'B'] }] })
    const response = await pressMockup(1)
    expect(response.statusCode).toBe(409)
    expect(response.json().details.reason).toBe('not_offered')
  })

  it('answers 404 for an unknown mockup and 400 for another mode', async () => {
    const { project } = await mockupsProject()
    await seedMockup(project.id)
    expect((await pressMockup(9)).statusCode).toBe(404)
    const bad = await app.inject({
      method: 'POST',
      url: '/api/projects/ASK/mockups/1/helps',
      payload: { mode: 'suggest' },
    })
    expect(bad.statusCode).toBe(400)
  })

  it('queues a help for the newest kits run, and refuses an older one', async () => {
    const { project } = await mockupsProject()
    await seedKits(project.id, ['a'], 1)
    await seedKits(project.id, ['b'], 2)
    expect((await pressKits(1)).statusCode).toBe(409)
    const ok = await pressKits(2)
    expect(ok.statusCode).toBe(201)
    expect(ok.json().subject).toHaveProperty('kits_run')
  })
})

describe('what a mockup helper reads and saves (AC27)', () => {
  it('lists the latest round’s pages, and refuses a foreign variant and an early file', async () => {
    const { project } = await mockupsProject()
    const mine = await seedMockup(project.id)
    const other = await seedMockup(project.id, { number: 2 })
    await pressMockup(1)
    const { help } = await claimed()
    const call = await toolsForProject(help.run_id, project.id, { helpId: help.id })
    const record = JSON.parse((await call('get_decision')).text)
    expect(record.variants).toHaveLength(3)
    expect(record.variants[0]).toHaveProperty('html')
    expect(record.offered).toEqual([...mine.rounds[0]!.variantIds, 'keep', 'dismiss'])

    const foreign = await call('save_help_result', {
      variant: other.rounds[0]!.variantIds[0],
      reasoning: 'r',
      unsure: 'u',
    })
    expect(foreign.text).toContain('not saved')
    const file = await call('save_help_result', { variant: 'file', reasoning: 'r', unsure: 'u' })
    expect(file.text).toContain('not saved')
    const ok = await call('save_help_result', {
      variant: mine.rounds[0]!.variantIds[1],
      reasoning: 'r',
      unsure: 'u',
    })
    expect(ok.isError).toBe(false)
  })

  it('accepts file once the mockup has a pick', async () => {
    const { project } = await mockupsProject()
    const mine = await seedMockup(project.id)
    await db()
      .updateTable('mockups')
      .set({ picked_variant_id: mine.rounds[0]!.variantIds[0]! })
      .execute()
    await pressMockup(1)
    const { help } = await claimed()
    const call = await toolsForProject(help.run_id, project.id, { helpId: help.id })
    const ok = await call('save_help_result', { variant: 'file', reasoning: 'r', unsure: 'u' })
    expect(ok.isError).toBe(false)
  })

  it('accepts plain for kits and refuses a suggestion of another run', async () => {
    const { project } = await mockupsProject()
    await seedKits(project.id, ['a'], 1)
    const newest = await seedKits(project.id, ['b'], 2)
    await pressKits(2)
    const { help } = await claimed()
    const call = await toolsForProject(help.run_id, project.id, { helpId: help.id })
    const old = await db().selectFrom('kit_suggestions').select(['id', 'run_id']).execute()
    const foreign = old.find((row) => row.run_id !== newest.runId)!
    const bad = await call('save_help_result', { variant: foreign.id, reasoning: 'r', unsure: 'u' })
    expect(bad.text).toContain('not saved')
    const ok = await call('save_help_result', { variant: 'plain', reasoning: 'r', unsure: 'u' })
    expect(ok.isError).toBe(false)
  })
})

describe('advice when the mockup moves on', () => {
  /** The advice the Mockups page lists now. */
  const listed = async (): Promise<(string | undefined)[]> => {
    const view = await app.inject({ method: 'GET', url: '/api/projects/ASK/mockups' })
    return (view.json().helps as { result?: { reasoning: string } | null }[]).map(
      (help) => help.result?.reasoning,
    )
  }
  const pick = (variantId: string) =>
    app.inject({
      method: 'POST',
      url: '/api/projects/ASK/mockups/1/pick',
      payload: { variant_id: variantId },
    })
  const nextRound = () =>
    app.inject({
      method: 'POST',
      url: '/api/projects/ASK/mockups/1/rounds',
      payload: { note: 'Move the note.' },
    })
  const endRound = () =>
    db()
      .updateTable('runs')
      .set({ status: 'succeeded', ended_at: new Date(), queued_at: null })
      .where('kind', '=', 'mockup')
      .execute()
  /** Ends the help with a result, its reasoning the one given. */
  const answer = (id: string, reasoning: string) =>
    db()
      .updateTable('helps')
      .set({
        status: 'succeeded',
        ended_at: new Date(),
        result: JSON.stringify({ variant: 'keep', reasoning, unsure: 'u' }),
      })
      .where('id', '=', id)
      .execute()

  it('survives a pick, and is gone once another round is asked for', async () => {
    const { project } = await mockupsProject()
    const mine = await seedMockup(project.id)
    await answer((await pressMockup(1)).json().id, 'Round 1 advice')
    expect((await pick(mine.rounds[0]!.variantIds[0]!)).statusCode).toBe(200)
    expect(await listed()).toEqual(['Round 1 advice'])

    expect((await nextRound()).statusCode).toBe(201)
    expect(await listed()).toEqual([])
    await endRound()
    expect(await listed()).toEqual([])

    await answer((await pressMockup(1)).json().id, 'Round 2 advice')
    expect(await listed()).toEqual(['Round 2 advice'])
  })

  it('leaves the advice on kits and on another mockup', async () => {
    const { project } = await mockupsProject()
    await seedKits(project.id, ['a'], 1)
    const mine = await seedMockup(project.id)
    await seedMockup(project.id, { number: 2 })
    await answer((await pressKits(1)).json().id, 'Kits advice')
    await answer((await pressMockup(2)).json().id, 'Other advice')
    await answer((await pressMockup(1)).json().id, 'Round 1 advice')
    await pick(mine.rounds[0]!.variantIds[0]!)
    expect((await nextRound()).statusCode).toBe(201)
    expect((await listed()).toSorted()).toEqual(['Kits advice', 'Other advice'])
  })

  it('stops a help still in flight when another round is asked for', async () => {
    const { project } = await mockupsProject()
    const mine = await seedMockup(project.id)
    const asked = (await pressMockup(1)).json().id
    await pick(mine.rounds[0]!.variantIds[0]!)
    await nextRound()
    await endRound()
    const help = await db().selectFrom('helps').select(['id', 'status']).executeTakeFirstOrThrow()
    expect(help).toEqual({ id: asked, status: 'stopped' })
    const again = await pressMockup(1)
    expect(again.statusCode).toBe(201)
    expect(again.json().id).not.toBe(asked)
  })
})
