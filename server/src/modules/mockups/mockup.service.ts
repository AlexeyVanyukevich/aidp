import type { Kysely, Transaction } from 'kysely'
import { claimPaths } from '../projects/project.repository.js'
import type { Database } from '../../db/schema.js'
import type { Bus } from '../../shared/bus.js'
import { publish, publishMockupsUpdated } from '../../shared/bus.js'
import { newToken } from '../../shared/tokens.js'
import { claimableRun, lockClaimant } from '../runners/eligibility.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import type { MockupKit, MockupRequest } from '../../shared/vocabulary.js'
import { NO_REQUESTER, type Requester } from '../auth/requester.js'
import { HelpService, settleProjectHelps, type HelpView } from '../approvals/help.service.js'
import { TaskRepository } from '../tasks/task.repository.js'
import {
  mockupRows,
  newestKits,
  roundsOf,
  runById,
  runInFlight,
  runsOf,
  type MockupRow,
  type MockupRunView,
  type RoundView,
  type SuggestionView,
} from './mockup.repository.js'

/** The longest brief or round note, counted after trimming. */
export const TEXT_LIMIT = 4_000
/** The longest focus note of a kits request, counted after trimming. */
export const KITS_NOTE_LIMIT = 1_000
const TITLE_LIMIT = 80

export type KitChoice =
  { choice: 'plain' } | { choice: 'auto' } | { choice: 'suggestion'; suggestion_id: string }

export interface MockupListEntry {
  number: number
  title: string
  state: MockupRow['state']
  kit: MockupKit | null
  picked_variant_id: string | null
  filed_task: string | null
  latest_round: {
    number: number
    status: string | null
    reason: string | null
    variants: number
  } | null
}

export interface MockupsView {
  kit: MockupKit | null
  requests: MockupRunView[]
  suggestions: (SuggestionView & { run_number: number })[]
  mockups: MockupListEntry[]
  helps: unknown[]
}

export interface MockupDetail {
  id: string
  number: number
  title: string
  brief: string
  state: MockupRow['state']
  kit: MockupKit | null
  picked_variant_id: string | null
  filed_task: string | null
  rounds: RoundView[]
}

/** Whether the error is the unique index of one mockup run in flight per project. */
const isInFlightRace = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '23505' &&
  (error as { constraint?: unknown }).constraint === 'runs_mockup_in_flight'

/** What a kit reads as in a filed task's provenance line. */
export function kitText(kit: MockupKit | null): string {
  if (kit === null) return 'not chosen'
  if (kit.kind === 'plain') return 'plain HTML'
  return kit.version === null ? kit.name : `${kit.name} ${kit.version}`
}

const tooLong = (field: string, text: string, limit: number) =>
  new ValidationError(`${field} is ${text.length} characters; the limit is ${limit}.`, { field })

export class MockupService {
  private readonly tasks: TaskRepository
  private readonly helps: HelpService

  constructor(
    private readonly db: Kysely<Database>,
    private readonly bus: Bus,
    private readonly clock: () => Date,
  ) {
    this.tasks = new TaskRepository(db)
    this.helps = new HelpService(db, bus, clock)
  }

  private async project(key: string) {
    const project = await this.db
      .selectFrom('projects')
      .select(['id', 'key', 'name', 'mockup_kit'])
      .where('key', '=', key)
      .executeTakeFirst()
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    return project
  }

  private async mockup(
    trx: Kysely<Database> | Transaction<Database>,
    projectId: string,
    number: number,
  ) {
    const row = await trx
      .selectFrom('mockups')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('number', '=', number)
      .executeTakeFirst()
    if (row === undefined) throw new NotFoundError(`No Mockup ${number}`)
    return row
  }

  /** The project row serializes requests; the unique index backs it. */
  private async lock(trx: Transaction<Database>, projectId: string): Promise<void> {
    await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .forNoKeyUpdate()
      .execute()
  }

  private inFlightError(run: MockupRunView) {
    return new ConflictError('A mockup request of this project is already in flight', {
      reason: 'in_flight',
      run,
    })
  }

  /** Runs a queueing step; a race on the unique index answers as the lock would have. */
  private async queueing<T>(projectId: string, body: (trx: Transaction<Database>) => Promise<T>) {
    try {
      return await this.db.transaction().execute(async (trx) => {
        await this.lock(trx, projectId)
        const busy = await runInFlight(trx, projectId)
        if (busy !== undefined) throw this.inFlightError(busy)
        return body(trx)
      })
    } catch (error) {
      if (isInFlightRace(error)) {
        const run = await runInFlight(this.db, projectId)
        if (run !== undefined) throw this.inFlightError(run)
      }
      throw error
    }
  }

  private async queueRun(
    trx: Transaction<Database>,
    projectId: string,
    values: { request: 'kits' | 'draw'; note: string | null; roundId: string | null },
    requester: Requester,
  ): Promise<string> {
    const last = await trx
      .selectFrom('runs')
      .select((eb) => eb.fn.max('number').as('n'))
      .where('project_id', '=', projectId)
      .where('kind', '=', 'mockup')
      .executeTakeFirst()
    const now = this.clock()
    const run = await trx
      .insertInto('runs')
      .values({
        task_id: null,
        project_id: projectId,
        kind: 'mockup',
        number: (last?.n ?? 0) + 1,
        status: 'queued',
        queued_at: now,
        created_at: now,
        mockup_request: values.request,
        mockup_note: values.note,
        mockup_round_id: values.roundId,
        started_by: requester.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await publish(trx, { topic: 'run.queued', runId: run.id })
    await publishMockupsUpdated(trx, projectId)
    return run.id
  }

  /** Queues a kits run; a project with a mockup run in flight answers 409. */
  async requestKits(
    key: string,
    rawNote: string | undefined,
    requester: Requester = NO_REQUESTER,
  ): Promise<MockupRunView> {
    const note = rawNote?.trim() ?? ''
    if (note.length > KITS_NOTE_LIMIT) throw tooLong('note', note, KITS_NOTE_LIMIT)
    const project = await this.project(key)
    return this.queueing(project.id, async (trx) => {
      const id = await this.queueRun(
        trx,
        project.id,
        { request: 'kits', note: note === '' ? null : note, roundId: null },
        requester,
      )
      return runById(trx, project.id, id)
    })
  }

  private async kitOf(
    trx: Kysely<Database> | Transaction<Database>,
    projectId: string,
    choice: KitChoice,
  ): Promise<MockupKit | null> {
    if (choice.choice === 'plain') return { kind: 'plain' }
    if (choice.choice === 'auto') return null
    const newest = await newestKits(trx, projectId)
    const found = newest?.suggestions.find((s) => s.id === choice.suggestion_id)
    if (found === undefined)
      throw new ConflictError('That kit suggestion is not offered now', { reason: 'not_offered' })
    return {
      kind: 'kit',
      name: found.name,
      registry: found.registry as 'npm' | 'pypi' | 'crates' | null,
      source: found.source,
      version: found.version,
      deprecated: found.deprecated,
    }
  }

  /** Creates a mockup, its Round 1 and the draw run. */
  async create(
    key: string,
    body: { brief: string; kit?: KitChoice | undefined },
    requester: Requester = NO_REQUESTER,
  ) {
    const brief = body.brief.trim()
    if (brief === '') throw new ValidationError('brief is blank', { field: 'brief' })
    if (brief.length > TEXT_LIMIT) throw tooLong('brief', brief, TEXT_LIMIT)
    const project = await this.project(key)
    const title = (brief.split('\n').find((line) => line.trim() !== '') ?? brief)
      .trim()
      .slice(0, TITLE_LIMIT)
    return this.queueing(project.id, async (trx) => {
      const kit =
        body.kit === undefined
          ? await trx
              .selectFrom('projects')
              .select('mockup_kit')
              .where('id', '=', project.id)
              .executeTakeFirstOrThrow()
              .then((row) => row.mockup_kit)
          : await this.kitOf(trx, project.id, body.kit)
      const last = await trx
        .selectFrom('mockups')
        .select((eb) => eb.fn.max('number').as('n'))
        .where('project_id', '=', project.id)
        .executeTakeFirst()
      const now = this.clock()
      const mockup = await trx
        .insertInto('mockups')
        .values({
          project_id: project.id,
          number: (last?.n ?? 0) + 1,
          title,
          brief,
          kit: kit === null ? null : JSON.stringify(kit),
          created_at: now,
          updated_at: now,
        })
        .returning(['id', 'number'])
        .executeTakeFirstOrThrow()
      const round = await trx
        .insertInto('mockup_rounds')
        .values({ mockup_id: mockup.id, number: 1, note: null, based_on_variant_id: null })
        .returning('id')
        .executeTakeFirstOrThrow()
      const runId = await this.queueRun(
        trx,
        project.id,
        { request: 'draw', note: null, roundId: round.id },
        requester,
      )
      await trx
        .updateTable('mockup_rounds')
        .set({ run_id: runId })
        .where('id', '=', round.id)
        .execute()
      return {
        mockup: { number: mockup.number, title, kit },
        run: await runById(trx, project.id, runId),
      }
    })
  }

  /** Stores the project's default kit; a suggestion is copied, so a later run changes nothing. */
  async setKit(
    key: string,
    body: { choice: 'plain' | 'auto' | 'suggestion'; suggestion_id?: string | undefined },
  ) {
    if (body.choice === 'suggestion' && body.suggestion_id === undefined)
      throw new ValidationError('suggestion_id is required for a suggestion', {
        field: 'suggestion_id',
      })
    const project = await this.project(key)
    return this.db.transaction().execute(async (trx) => {
      const kit = await this.kitOf(
        trx,
        project.id,
        body.choice === 'suggestion'
          ? { choice: 'suggestion', suggestion_id: body.suggestion_id ?? '' }
          : { choice: body.choice },
      )
      await trx
        .updateTable('projects')
        .set({ mockup_kit: kit === null ? null : JSON.stringify(kit) })
        .where('id', '=', project.id)
        .execute()
      await publishMockupsUpdated(trx, project.id)
      return { kit }
    })
  }

  /** Creates the next round and queues its draw run. */
  async requestRound(
    key: string,
    number: number,
    body: { note: string; variant_id?: string | undefined },
    requester: Requester = NO_REQUESTER,
  ) {
    const note = body.note.trim()
    if (note === '') throw new ValidationError('note is blank', { field: 'note' })
    if (note.length > TEXT_LIMIT) throw tooLong('note', note, TEXT_LIMIT)
    const project = await this.project(key)
    const mockup = await this.mockup(this.db, project.id, number)
    if (body.variant_id !== undefined) await this.variantOf(mockup.id, body.variant_id)
    if (mockup.state === 'dismissed' || mockup.state === 'filed')
      throw new ConflictError('This mockup is settled', { reason: 'settled' })
    return this.queueing(project.id, async (trx) => {
      const current = await trx
        .selectFrom('mockups')
        .select(['id', 'state', 'picked_variant_id'])
        .where('id', '=', mockup.id)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (current.state === 'dismissed' || current.state === 'filed')
        throw new ConflictError('This mockup is settled', { reason: 'settled' })
      let base: string | null = body.variant_id ?? current.picked_variant_id
      if (base === null) {
        const any = await trx
          .selectFrom('mockup_variants')
          .innerJoin('mockup_rounds', 'mockup_rounds.id', 'mockup_variants.round_id')
          .select('mockup_variants.id')
          .where('mockup_rounds.mockup_id', '=', mockup.id)
          .limit(1)
          .executeTakeFirst()
        if (any !== undefined)
          throw new ConflictError('Pick the variant to change first', { reason: 'no_pick' })
        base = null
      }
      const last = await trx
        .selectFrom('mockup_rounds')
        .select((eb) => eb.fn.max('number').as('n'))
        .where('mockup_id', '=', mockup.id)
        .executeTakeFirst()
      const round = await trx
        .insertInto('mockup_rounds')
        .values({
          mockup_id: mockup.id,
          number: (last?.n ?? 0) + 1,
          note,
          based_on_variant_id: base,
        })
        .returning(['id', 'number'])
        .executeTakeFirstOrThrow()
      const runId = await this.queueRun(
        trx,
        project.id,
        { request: 'draw', note: null, roundId: round.id },
        requester,
      )
      await trx
        .updateTable('mockup_rounds')
        .set({ run_id: runId })
        .where('id', '=', round.id)
        .execute()
      // Advice was given on the round before: it does not stand for the one now asked for.
      await settleProjectHelps(trx, project.id, this.clock())
      return { round: { number: round.number }, run: await runById(trx, project.id, runId) }
    })
  }

  private async variantOf(mockupId: string, variantId: string) {
    const variant = await this.db
      .selectFrom('mockup_variants')
      .innerJoin('mockup_rounds', 'mockup_rounds.id', 'mockup_variants.round_id')
      .select(['mockup_variants.id', 'mockup_variants.label'])
      .where('mockup_variants.id', '=', variantId)
      .where('mockup_rounds.mockup_id', '=', mockupId)
      .executeTakeFirst()
    if (variant === undefined) throw new NotFoundError('No such variant')
    return variant
  }

  async pick(key: string, number: number, variantId: string) {
    const project = await this.project(key)
    const mockup = await this.mockup(this.db, project.id, number)
    await this.variantOf(mockup.id, variantId)
    return this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('mockups')
        .select('state')
        .where('id', '=', mockup.id)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (current.state === 'dismissed' || current.state === 'filed')
        throw new ConflictError('This mockup is settled', { reason: 'settled' })
      await trx
        .updateTable('mockups')
        .set({ picked_variant_id: variantId, updated_at: this.clock() })
        .where('id', '=', mockup.id)
        .execute()
      await publishMockupsUpdated(trx, project.id)
      return { picked_variant_id: variantId }
    })
  }

  /** Keeps, dismisses or files a mockup; filing makes one task in the same transaction. */
  async settle(
    key: string,
    number: number,
    outcome: 'keep' | 'dismiss' | 'file',
    requester: Requester = NO_REQUESTER,
  ) {
    const project = await this.project(key)
    const found = await this.mockup(this.db, project.id, number)
    return this.db.transaction().execute(async (trx) => {
      await this.lock(trx, project.id)
      const mockup = await trx
        .selectFrom('mockups')
        .selectAll()
        .where('id', '=', found.id)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (mockup.state === 'dismissed' || mockup.state === 'filed')
        throw new ConflictError('This mockup is settled', { reason: 'settled' })
      const now = this.clock()
      if (outcome !== 'file') {
        const state = outcome === 'keep' ? 'kept' : 'dismissed'
        await trx
          .updateTable('mockups')
          .set({ state, updated_at: now })
          .where('id', '=', mockup.id)
          .execute()
        await publishMockupsUpdated(trx, project.id)
        return { number, state, task: null as string | null }
      }
      if (mockup.picked_variant_id === null)
        throw new ConflictError('Pick a variant before filing', { reason: 'no_pick' })
      const variant = await trx
        .selectFrom('mockup_variants')
        .select('label')
        .where('id', '=', mockup.picked_variant_id)
        .executeTakeFirstOrThrow()
      const line = `Filed from Mockup ${number} of ${project.key}, variant "${variant.label}", kit ${kitText(mockup.kit)}.`
      const id = await this.tasks.insert(
        project.id,
        {
          title: mockup.title,
          description_md: `${mockup.brief}\n\n${line}`,
          createdBy: requester.userId,
        },
        trx,
      )
      await trx.updateTable('tasks').set({ mockup_id: mockup.id }).where('id', '=', id).execute()
      await trx
        .updateTable('mockups')
        .set({ state: 'filed', filed_task_id: id, updated_at: now })
        .where('id', '=', mockup.id)
        .execute()
      const task = await trx
        .selectFrom('tasks')
        .select('number')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'task.updated', taskId: id })
      await publishMockupsUpdated(trx, project.id)
      return { number, state: 'filed' as const, task: `${project.key}-${task.number}` }
    })
  }

  async view(key: string): Promise<MockupsView> {
    const project = await this.project(key)
    const newest = await newestKits(this.db, project.id)
    const rows = await mockupRows(this.db, project.id)
    const mockups: MockupListEntry[] = []
    for (const row of rows) {
      const rounds = await roundsOf(this.db, row.id)
      const latest = rounds[rounds.length - 1]
      mockups.push({
        number: row.number,
        title: row.title,
        state: row.state,
        kit: row.kit,
        picked_variant_id: row.picked_variant_id,
        filed_task: row.filed_task,
        latest_round:
          latest === undefined
            ? null
            : {
                number: latest.number,
                status: latest.run?.status ?? null,
                reason: latest.run?.reason ?? null,
                variants: latest.variants.length,
              },
      })
    }
    return {
      kit: project.mockup_kit,
      requests: await runsOf(this.db, project.id),
      suggestions: (newest?.suggestions ?? []).map((s) => ({
        ...s,
        run_number: newest?.run.number ?? 0,
      })),
      mockups,
      helps: await this.helps.forProject(project.id, project.key, 'mockup'),
    }
  }

  /** Asks for help with a mockup. */
  async askHelp(
    key: string,
    number: number,
    mode: string,
    requester: Requester = NO_REQUESTER,
  ): Promise<HelpView> {
    const project = await this.project(key)
    return this.helps.createForMockup(project.id, { mockupNumber: number }, mode, requester.userId)
  }

  /** Asks for help with the choice among the suggestions of a kits run. */
  async askKitsHelp(
    key: string,
    runNumber: number,
    mode: string,
    requester: Requester = NO_REQUESTER,
  ): Promise<HelpView> {
    const project = await this.project(key)
    return this.helps.createForMockup(project.id, { kits: runNumber }, mode, requester.userId)
  }

  async detail(key: string, number: number): Promise<MockupDetail> {
    const project = await this.project(key)
    const row = (await mockupRows(this.db, project.id)).find((r) => r.number === number)
    if (row === undefined) throw new NotFoundError(`No Mockup ${number}`)
    return {
      id: row.id,
      number: row.number,
      title: row.title,
      brief: row.brief,
      state: row.state,
      kit: row.kit,
      picked_variant_id: row.picked_variant_id,
      filed_task: row.filed_task,
      rounds: await roundsOf(this.db, row.id),
    }
  }

  async variant(key: string, number: number, variantId: string) {
    const project = await this.project(key)
    const mockup = await this.mockup(this.db, project.id, number)
    const row = await this.db
      .selectFrom('mockup_variants')
      .innerJoin('mockup_rounds', 'mockup_rounds.id', 'mockup_variants.round_id')
      .select([
        'mockup_variants.html',
        'mockup_variants.states',
        'mockup_variants.kit_gaps',
        'mockup_variants.approximates',
      ])
      .where('mockup_variants.id', '=', variantId)
      .where('mockup_rounds.mockup_id', '=', mockup.id)
      .executeTakeFirst()
    if (row === undefined) throw new NotFoundError('No such variant')
    return row
  }
}

export interface MockupWork {
  run: {
    id: string
    number: number
    request: MockupRequest
    note: string | null
    worktree_path: string | null
  }
  project: {
    key: string
    name: string
    repo_path: string | null
    repo_kept: boolean
    github_repo: string
    base_branch: string
  }
  links: {
    key: string
    name: string
    note: string | null
    repo_path: string | null
    repo_kept: boolean
    github_repo: string
    base_branch: string
  }[]
  /** A draw run's: the mockup, its round and the variant the round starts from. */
  draw: {
    mockup_number: number
    title: string
    brief: string
    kit: MockupKit | null
    round: number
    note: string | null
    base_variant_id: string | null
  } | null
}

const TOKEN_LIFETIME_MS = 4 * 3600_000

/**
 * The runner's side of a mockup request: claimed on its own routes, never by the main claim, so it
 * takes no spec or delivery slot. Only a `queued` run is claimed; a run is never resumed.
 */
export class MockupLane {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly bus: Bus,
    private readonly clock: () => Date,
    /** The machine the server answers for: a claim names its paths. */
    private readonly machineId: string,
  ) {}

  async claim(runnerId: string, waitMs: number, registered = false): Promise<MockupWork | null> {
    const first = await this.tryClaim(runnerId, registered)
    if (first !== null || waitMs === 0) return first
    await this.bus.next('run.queued', waitMs)
    return this.tryClaim(runnerId, registered)
  }

  private async tryClaim(runnerId: string, registered: boolean): Promise<MockupWork | null> {
    return this.db.transaction().execute(async (trx) => {
      const claimant = registered ? await lockClaimant(trx, runnerId) : undefined
      if (claimant === null) return null
      const run = await trx
        .selectFrom('runs')
        .$if(claimant !== undefined, (query) => query.where(claimableRun(claimant!)))
        .select([
          'id',
          'number',
          'mockup_request',
          'mockup_note',
          'mockup_round_id',
          'worktree_path',
          'project_id',
        ])
        .where('kind', '=', 'mockup')
        .where('status', '=', 'queued')
        .orderBy('created_at')
        .limit(1)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst()
      if (run === undefined || run.project_id === null || run.mockup_request === null) return null
      const now = this.clock()
      await trx
        .updateTable('runs')
        .set({
          status: 'running',
          runner_id: runnerId,
          started_at: now,
          last_heartbeat_at: now,
          queued_at: null,
        })
        .where('id', '=', run.id)
        .execute()
      const project = await trx
        .selectFrom('projects')
        .select(['key', 'name', 'github_repo', 'base_branch'])
        .where('id', '=', run.project_id)
        .executeTakeFirstOrThrow()
      const linkRows = await trx
        .selectFrom('project_links')
        .innerJoin('projects', 'projects.id', 'project_links.linked_project_id')
        .select([
          'projects.key',
          'projects.name',
          'project_links.note',
          'projects.github_repo',
          'projects.base_branch',
        ])
        .where('project_links.project_id', '=', run.project_id)
        .orderBy('projects.key')
        .execute()
      const own = await claimPaths(trx, this.machineId, [
        project.key,
        ...linkRows.map((l) => l.key),
      ])
      const links = linkRows.map((link) => ({ ...link, ...own(link.key) }))
      let draw: MockupWork['draw'] = null
      if (run.mockup_request === 'draw' && run.mockup_round_id !== null) {
        const round = await trx
          .selectFrom('mockup_rounds')
          .innerJoin('mockups', 'mockups.id', 'mockup_rounds.mockup_id')
          .select([
            'mockups.number as mockup_number',
            'mockups.title',
            'mockups.brief',
            'mockups.kit',
            'mockup_rounds.number as round',
            'mockup_rounds.note',
            'mockup_rounds.based_on_variant_id',
          ])
          .where('mockup_rounds.id', '=', run.mockup_round_id)
          .executeTakeFirstOrThrow()
        draw = {
          mockup_number: round.mockup_number,
          title: round.title,
          brief: round.brief,
          kit: round.kit,
          round: round.round,
          note: round.note,
          base_variant_id: round.based_on_variant_id,
        }
      }
      await publishMockupsUpdated(trx, run.project_id)
      return {
        run: {
          id: run.id,
          number: run.number,
          request: run.mockup_request,
          note: run.mockup_note,
          worktree_path: run.worktree_path,
        },
        project: { ...project, ...own(project.key) },
        links,
        draw,
      }
    })
  }

  async heartbeat(runnerId: string, runIds: string[]): Promise<{ stop: string[] }> {
    if (runIds.length === 0) return { stop: [] }
    await this.db
      .updateTable('runs')
      .set({ last_heartbeat_at: this.clock() })
      .where('id', 'in', runIds)
      .where('kind', '=', 'mockup')
      .where('runner_id', '=', runnerId)
      .where('status', '=', 'running')
      .execute()
    const rows = await this.db
      .selectFrom('runs')
      .select(['id', 'status', 'runner_id'])
      .where('id', 'in', runIds)
      .where('kind', '=', 'mockup')
      .execute()
    const known = new Map(rows.map((row) => [row.id, row]))
    return {
      stop: runIds.filter((id) => {
        const row = known.get(id)
        return row === undefined || row.runner_id !== runnerId || row.status !== 'running'
      }),
    }
  }

  async issueToken(runId: string): Promise<{ token: string }> {
    const run = await this.db
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .where('kind', '=', 'mockup')
      .executeTakeFirst()
    if (run?.status !== 'running')
      throw new ConflictError('Tokens are issued only for a running mockup run')
    const { token, hash } = newToken()
    await this.db
      .insertInto('run_tokens')
      .values({
        run_id: runId,
        token_hash: hash,
        expires_at: new Date(this.clock().getTime() + TOKEN_LIFETIME_MS),
      })
      .execute()
    return { token }
  }

  /** The runner's word that the run ended without finishing: failed, with its reason. */
  async fail(runId: string, reason: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const now = this.clock()
      const run = await trx
        .updateTable('runs')
        .set({ status: 'failed', failure_reason: reason, ended_at: now, queued_at: null })
        .where('id', '=', runId)
        .where('kind', '=', 'mockup')
        .where('status', 'in', ['queued', 'running'])
        .returning('project_id')
        .executeTakeFirst()
      if (run === undefined) return
      await trx
        .updateTable('phases')
        .set({ status: 'failed', interrupted: true, ended_at: now })
        .where('run_id', '=', runId)
        .where('status', '=', 'running')
        .execute()
      if (run.project_id !== null) await publishMockupsUpdated(trx, run.project_id)
    })
  }

  /** A runner that moved to new code gives back a run it claimed: it is queued again. */
  async release(runId: string, runnerId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const now = this.clock()
      const run = await trx
        .updateTable('runs')
        .set({
          status: 'queued',
          runner_id: null,
          started_at: null,
          last_heartbeat_at: null,
          queued_at: now,
        })
        .where('id', '=', runId)
        .where('kind', '=', 'mockup')
        .where('status', '=', 'running')
        .where('runner_id', '=', runnerId)
        .returning('project_id')
        .executeTakeFirst()
      if (run === undefined) return
      await trx
        .updateTable('phases')
        .set({ status: 'failed', interrupted: true, ended_at: now })
        .where('run_id', '=', runId)
        .where('status', '=', 'running')
        .execute()
      await publish(trx, { topic: 'run.queued', runId })
      if (run.project_id !== null) await publishMockupsUpdated(trx, run.project_id)
    })
  }

  /** Which of these run ids are mockup runs that have ended: their leftovers can be removed. */
  async ended(runIds: string[], holder?: string): Promise<string[]> {
    if (runIds.length === 0) return []
    const rows = await this.db
      .selectFrom('runs')
      .select('id')
      .$if(holder !== undefined, (query) => query.where('runner_id', '=', holder!))
      .where('id', 'in', runIds)
      .where('kind', '=', 'mockup')
      .where('status', 'in', ['succeeded', 'failed', 'cancelled'])
      .execute()
    return rows.map((row) => row.id)
  }
}
