import { seedProject } from './fixtures.js'
import { getTestDb } from './helpers.js'

type Status = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

const ENDED: Status[] = ['succeeded', 'failed', 'cancelled']

/** A mockup run of the project, in the status given. */
export async function addMockupRun(
  projectId: string,
  options: {
    request?: 'kits' | 'draw'
    status?: Status
    number?: number
    roundId?: string | null
    note?: string | null
    reason?: string | null
  } = {},
): Promise<string> {
  const status = options.status ?? 'queued'
  const request = options.request ?? 'draw'
  const row = await getTestDb()
    .insertInto('runs')
    .values({
      task_id: null,
      project_id: projectId,
      kind: 'mockup',
      number: options.number ?? 1,
      status,
      mockup_request: request,
      mockup_note: request === 'kits' ? (options.note ?? null) : null,
      mockup_round_id: options.roundId ?? null,
      queued_at: status === 'queued' ? new Date() : null,
      started_at: status === 'queued' ? null : new Date(),
      last_heartbeat_at: status === 'running' ? new Date() : null,
      ended_at: ENDED.includes(status) ? new Date() : null,
      failure_reason: options.reason ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

export const PAGE = '<!doctype html><html><body><h1>Page</h1></body></html>'

/** A kits run that succeeded with the suggestions given. */
export async function seedKits(
  projectId: string,
  names: string[] = ['alpha', 'beta'],
  number = 1,
): Promise<{ runId: string; ids: string[] }> {
  const runId = await addMockupRun(projectId, { request: 'kits', status: 'succeeded', number })
  const ids: string[] = []
  for (const [position, name] of names.entries()) {
    const row = await getTestDb()
      .insertInto('kit_suggestions')
      .values({
        run_id: runId,
        position,
        name,
        registry: 'npm',
        source: 'suggested',
        version: '1.0.0',
        deprecated: 'no',
        deprecation_message: null,
        reason: 'r',
        adoption_cost: 'c',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    ids.push(row.id)
  }
  return { runId, ids }
}

/**
 * A mockup of the project with the rounds given: each round has the variants labelled and its
 * run in the status given (a round with no run has none).
 */
export async function seedMockup(
  projectId: string,
  options: {
    number?: number
    state?: 'open' | 'kept' | 'dismissed' | 'filed'
    rounds?: { status: Status; labels: string[]; note?: string | null }[]
    kit?: object | null
  } = {},
) {
  const db = getTestDb()
  const number = options.number ?? 1
  const mockup = await db
    .insertInto('mockups')
    .values({
      project_id: projectId,
      number,
      title: `Mockup ${number}`,
      brief: 'A brief',
      kit: options.kit === undefined || options.kit === null ? null : JSON.stringify(options.kit),
      state: options.state ?? 'open',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const rounds: { id: string; runId: string; variantIds: string[] }[] = []
  let runNumber = (
    await db
      .selectFrom('runs')
      .select('number')
      .where('project_id', '=', projectId)
      .where('kind', '=', 'mockup')
      .execute()
  ).length
  for (const [index, spec] of (
    options.rounds ?? [{ status: 'succeeded', labels: ['A', 'B', 'C'] }]
  ).entries()) {
    const round = await db
      .insertInto('mockup_rounds')
      .values({
        mockup_id: mockup.id,
        number: index + 1,
        note: spec.note ?? (index === 0 ? null : 'change'),
        based_on_variant_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    runNumber += 1
    const runId = await addMockupRun(projectId, {
      status: spec.status,
      number: runNumber,
      roundId: round.id,
      reason: spec.status === 'failed' ? 'the session saved nothing' : null,
    })
    await db
      .updateTable('mockup_rounds')
      .set({ run_id: runId })
      .where('id', '=', round.id)
      .execute()
    const variantIds: string[] = []
    for (const [position, label] of spec.labels.entries()) {
      const variant = await db
        .insertInto('mockup_variants')
        .values({
          round_id: round.id,
          position,
          label,
          html: PAGE,
          states: JSON.stringify(['State']),
          kit_gaps: JSON.stringify([]),
          approximates: false,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      variantIds.push(variant.id)
    }
    rounds.push({ id: round.id, runId, variantIds })
  }
  return { id: mockup.id, number, rounds }
}

export async function mockupsProject(key = 'ASK') {
  const db = getTestDb()
  const project = await seedProject(db, { key })
  const other = await seedProject(db, { key: 'OTH' })
  return { project, other }
}
