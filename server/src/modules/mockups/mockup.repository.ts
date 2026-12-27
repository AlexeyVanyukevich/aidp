import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import type { MockupKit, MockupRequest, MockupState, RunStatus } from '../../shared/vocabulary.js'

type Db = Kysely<Database> | Transaction<Database>

/** One mockup run, as the page shows it. */
export interface MockupRunView {
  id: string
  number: number
  status: RunStatus
  request: MockupRequest
  note: string | null
  mockup_number: number | null
  round: number | null
  reason: string | null
  created_at: Date
  ended_at: Date | null
}

const runQuery = (db: Db, projectId: string) =>
  db
    .selectFrom('runs')
    .leftJoin('mockup_rounds', 'mockup_rounds.id', 'runs.mockup_round_id')
    .leftJoin('mockups', 'mockups.id', 'mockup_rounds.mockup_id')
    .select([
      'runs.id',
      'runs.number',
      'runs.status',
      'runs.mockup_request',
      'runs.mockup_note',
      'mockups.number as mockup_number',
      'mockup_rounds.number as round',
      'runs.failure_reason',
      'runs.created_at',
      'runs.ended_at',
    ])
    .where('runs.project_id', '=', projectId)
    .where('runs.kind', '=', 'mockup')

const runView = (row: {
  id: string
  number: number
  status: RunStatus
  mockup_request: MockupRequest | null
  mockup_note: string | null
  mockup_number: number | null
  round: number | null
  failure_reason: string | null
  created_at: Date
  ended_at: Date | null
}): MockupRunView => ({
  id: row.id,
  number: row.number,
  status: row.status,
  request: row.mockup_request ?? 'draw',
  note: row.mockup_note,
  mockup_number: row.mockup_number,
  round: row.round,
  reason: row.failure_reason,
  created_at: row.created_at,
  ended_at: row.ended_at,
})

export async function runsOf(db: Db, projectId: string): Promise<MockupRunView[]> {
  const rows = await runQuery(db, projectId)
    .orderBy('runs.created_at', 'desc')
    .orderBy('runs.number', 'desc')
    .execute()
  return rows.map(runView)
}

export async function runInFlight(db: Db, projectId: string): Promise<MockupRunView | undefined> {
  const row = await runQuery(db, projectId)
    .where('runs.status', 'in', ['queued', 'running'])
    .executeTakeFirst()
  return row === undefined ? undefined : runView(row)
}

export async function runById(db: Db, projectId: string, runId: string): Promise<MockupRunView> {
  return runView(
    await runQuery(db, projectId).where('runs.id', '=', runId).executeTakeFirstOrThrow(),
  )
}

export interface SuggestionView {
  id: string
  name: string
  registry: string | null
  source: 'project' | 'linked' | 'suggested'
  version: string | null
  deprecated: 'yes' | 'no' | 'not_reported'
  deprecation_message: string | null
  reason: string
  adoption_cost: string
}

const SUGGESTION_COLUMNS = [
  'kit_suggestions.id',
  'kit_suggestions.name',
  'kit_suggestions.registry',
  'kit_suggestions.source',
  'kit_suggestions.version',
  'kit_suggestions.deprecated',
  'kit_suggestions.deprecation_message',
  'kit_suggestions.reason',
  'kit_suggestions.adoption_cost',
] as const

/** The newest succeeded kits run of the project that saved suggestions, with them. */
export async function newestKits(
  db: Db,
  projectId: string,
): Promise<{ run: { id: string; number: number }; suggestions: SuggestionView[] } | undefined> {
  const run = await db
    .selectFrom('runs')
    .select(['id', 'number'])
    .where('project_id', '=', projectId)
    .where('kind', '=', 'mockup')
    .where('mockup_request', '=', 'kits')
    .where('status', '=', 'succeeded')
    .orderBy('number', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (run === undefined) return undefined
  const suggestions = await db
    .selectFrom('kit_suggestions')
    .select(SUGGESTION_COLUMNS)
    .where('run_id', '=', run.id)
    .orderBy('position')
    .execute()
  return { run, suggestions }
}

export interface VariantSummary {
  id: string
  label: string
  states: string[]
  kit_gaps: string[]
  approximates: boolean
  characters: number
}

export interface RoundView {
  id: string
  number: number
  note: string | null
  based_on_variant_id: string | null
  run: { id: string; status: RunStatus; reason: string | null } | null
  variants: VariantSummary[]
}

export async function roundsOf(db: Db, mockupId: string): Promise<RoundView[]> {
  const rounds = await db
    .selectFrom('mockup_rounds')
    .leftJoin('runs', 'runs.id', 'mockup_rounds.run_id')
    .select([
      'mockup_rounds.id',
      'mockup_rounds.number',
      'mockup_rounds.note',
      'mockup_rounds.based_on_variant_id',
      'runs.id as run_id',
      'runs.status',
      'runs.failure_reason',
    ])
    .where('mockup_rounds.mockup_id', '=', mockupId)
    .orderBy('mockup_rounds.number')
    .execute()
  if (rounds.length === 0) return []
  const variants = await db
    .selectFrom('mockup_variants')
    .select([
      'id',
      'round_id',
      'label',
      'states',
      'kit_gaps',
      'approximates',
      sql<number>`char_length(html)`.as('characters'),
    ])
    .where(
      'round_id',
      'in',
      rounds.map((round) => round.id),
    )
    .orderBy('position')
    .execute()
  return rounds.map((round) => ({
    id: round.id,
    number: round.number,
    note: round.note,
    based_on_variant_id: round.based_on_variant_id,
    run:
      round.run_id === null || round.status === null
        ? null
        : { id: round.run_id, status: round.status, reason: round.failure_reason },
    variants: variants
      .filter((variant) => variant.round_id === round.id)
      .map((variant) => ({
        id: variant.id,
        label: variant.label,
        states: variant.states,
        kit_gaps: variant.kit_gaps,
        approximates: variant.approximates,
        characters: Number(variant.characters),
      })),
  }))
}

export interface MockupRow {
  id: string
  number: number
  title: string
  brief: string
  kit: MockupKit | null
  state: MockupState
  picked_variant_id: string | null
  filed_task: string | null
  created_at: Date
}

export async function mockupRows(db: Db, projectId: string): Promise<MockupRow[]> {
  const rows = await db
    .selectFrom('mockups')
    .leftJoin('tasks', 'tasks.id', 'mockups.filed_task_id')
    .innerJoin('projects', 'projects.id', 'mockups.project_id')
    .select([
      'mockups.id',
      'mockups.number',
      'mockups.title',
      'mockups.brief',
      'mockups.kit',
      'mockups.state',
      'mockups.picked_variant_id',
      'mockups.created_at',
      'projects.key',
      'tasks.number as task_number',
    ])
    .where('mockups.project_id', '=', projectId)
    .orderBy('mockups.number', 'desc')
    .execute()
  return rows.map((row) => ({
    id: row.id,
    number: row.number,
    title: row.title,
    brief: row.brief,
    kit: row.kit,
    state: row.state,
    picked_variant_id: row.picked_variant_id,
    filed_task: row.task_number === null ? null : `${row.key}-${row.task_number}`,
    created_at: row.created_at,
  }))
}

export interface FiledMockup {
  number: number
  brief: string
  kit: MockupKit | null
  approximates: boolean
  note: string | null
  variant: { label: string; html: string; states: string[]; kit_gaps: string[] }
}

/** What a task filed from a mockup carries into its spec run: the picked variant's page. */
export async function filedMockup(db: Db, mockupId: string): Promise<FiledMockup | null> {
  const mockup = await db
    .selectFrom('mockups')
    .select(['id', 'number', 'brief', 'kit', 'picked_variant_id'])
    .where('id', '=', mockupId)
    .executeTakeFirst()
  if (mockup === undefined || mockup.picked_variant_id === null) return null
  const variant = await db
    .selectFrom('mockup_variants')
    .select(['label', 'html', 'states', 'kit_gaps', 'approximates'])
    .where('id', '=', mockup.picked_variant_id)
    .executeTakeFirst()
  if (variant === undefined) return null
  const last = await db
    .selectFrom('mockup_rounds')
    .select('note')
    .where('mockup_id', '=', mockup.id)
    .orderBy('number', 'desc')
    .limit(1)
    .executeTakeFirst()
  return {
    number: mockup.number,
    brief: mockup.brief,
    kit: mockup.kit,
    approximates: variant.approximates,
    note: last?.note ?? null,
    variant: {
      label: variant.label,
      html: variant.html,
      states: variant.states,
      kit_gaps: variant.kit_gaps,
    },
  }
}

/** What a mockup help reads: the mockups and the kits run it may advise on now. */
export interface MockupHelpFacts {
  offeredMockups: string[]
  kitsRun: string | null
}

/**
 * The mockups of the project that are open or kept and whose latest round succeeded, and its
 * newest succeeded kits run with suggestions.
 */
export async function mockupHelpFacts(db: Db, projectId: string): Promise<MockupHelpFacts> {
  const rows = await db
    .selectFrom('mockups')
    .select(['id', 'number'])
    .where('project_id', '=', projectId)
    .where('state', 'in', ['open', 'kept'])
    .execute()
  const offeredMockups: string[] = []
  for (const row of rows) {
    const latest = await db
      .selectFrom('mockup_rounds')
      .innerJoin('runs', 'runs.id', 'mockup_rounds.run_id')
      .select('runs.status')
      .where('mockup_rounds.mockup_id', '=', row.id)
      .orderBy('mockup_rounds.number', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (latest?.status === 'succeeded') offeredMockups.push(row.id)
  }
  const newest = await newestKits(db, projectId)
  return {
    offeredMockups,
    kitsRun: newest !== undefined && newest.suggestions.length > 0 ? newest.run.id : null,
  }
}

/**
 * What a help of the subject may recommend now: for a mockup, the variants of its latest round,
 * `keep`, `dismiss`, and `file` once it has a pick; for kits, the run's suggestions and `plain`.
 */
export async function mockupOffered(
  db: Db,
  subject: { mockup_id: string } | { kits_run: string },
): Promise<string[]> {
  if ('kits_run' in subject) {
    const suggestions = await db
      .selectFrom('kit_suggestions')
      .select('id')
      .where('run_id', '=', subject.kits_run)
      .orderBy('position')
      .execute()
    return [...suggestions.map((s) => s.id), 'plain']
  }
  const mockup = await db
    .selectFrom('mockups')
    .select(['id', 'picked_variant_id'])
    .where('id', '=', subject.mockup_id)
    .executeTakeFirst()
  if (mockup === undefined) return []
  const latest = await db
    .selectFrom('mockup_rounds')
    .select('id')
    .where('mockup_id', '=', mockup.id)
    .orderBy('number', 'desc')
    .limit(1)
    .executeTakeFirst()
  const variants =
    latest === undefined
      ? []
      : await db
          .selectFrom('mockup_variants')
          .select('id')
          .where('round_id', '=', latest.id)
          .orderBy('position')
          .execute()
  return [
    ...variants.map((v) => v.id),
    'keep',
    'dismiss',
    ...(mockup.picked_variant_id === null ? [] : ['file']),
  ]
}
