import type { Kysely } from 'kysely'
import { claimPaths } from '../projects/project.repository.js'
import type { Database } from '../../db/schema.js'
import type { Bus } from '../../shared/bus.js'
import { publish, publishIdeasUpdated } from '../../shared/bus.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import type { ProposalOutcome, RunStatus } from '../../shared/vocabulary.js'
import { newToken } from '../../shared/tokens.js'
import { HelpService, type HelpView } from '../approvals/help.service.js'
import { claimableRun, lockClaimant } from '../runners/eligibility.js'
import { NO_REQUESTER, type Requester } from '../auth/requester.js'
import { ideasOf, type ProposalView } from '../proposals/proposal.repository.js'
import { ProposalService } from '../proposals/proposal.service.js'
import { NOTE_LIMIT } from './idea.schemas.js'

/** One ideas request, as the page shows it. */
export interface RequestView {
  id: string
  number: number
  status: RunStatus
  note: string | null
  /** Why a failed request failed; null otherwise. */
  reason: string | null
  created_at: Date
  ended_at: Date | null
}

export interface IdeasView {
  requests: RequestView[]
  ideas: ProposalView[]
  helps: HelpView[]
}

const COLUMNS = [
  'id',
  'number',
  'status',
  'ideas_note',
  'failure_reason',
  'created_at',
  'ended_at',
] as const

const viewOf = (row: {
  id: string
  number: number
  status: RunStatus
  ideas_note: string | null
  failure_reason: string | null
  created_at: Date
  ended_at: Date | null
}): RequestView => ({
  id: row.id,
  number: row.number,
  status: row.status,
  note: row.ideas_note,
  reason: row.failure_reason,
  created_at: row.created_at,
  ended_at: row.ended_at,
})

/** Whether the error is the unique index of one ideas run in flight per project. */
const isInFlightRace = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '23505' &&
  (error as { constraint?: unknown }).constraint === 'runs_ideas_in_flight'

export class IdeaService {
  private readonly proposals: ProposalService
  private readonly helps: HelpService

  constructor(
    private readonly db: Kysely<Database>,
    bus: Bus,
    private readonly clock: () => Date,
  ) {
    this.proposals = new ProposalService(db, clock)
    this.helps = new HelpService(db, bus, clock)
  }

  private async project(key: string) {
    const project = await this.db
      .selectFrom('projects')
      .select(['id', 'key'])
      .where('key', '=', key)
      .executeTakeFirst()
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    return project
  }

  private async inFlight(projectId: string): Promise<RequestView | undefined> {
    const row = await this.db
      .selectFrom('runs')
      .select(COLUMNS)
      .where('project_id', '=', projectId)
      .where('kind', '=', 'ideas')
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst()
    return row === undefined ? undefined : viewOf(row)
  }

  /** Queues one ideas run for the project; a project with one in flight answers 409. */
  async request(key: string, rawNote: string | undefined, requester: Requester = NO_REQUESTER) {
    const note = rawNote?.trim() ?? ''
    if (note.length > NOTE_LIMIT)
      throw new ValidationError(`note is ${note.length} characters; the limit is ${NOTE_LIMIT}.`, {
        field: 'note',
      })
    const project = await this.project(key)
    const inFlightError = (run: RequestView) =>
      new ConflictError('An ideas request of this project is already in flight', {
        reason: 'in_flight',
        run,
      })
    try {
      return await this.db.transaction().execute(async (trx) => {
        // The project row serializes requests; the unique index backs it.
        await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', project.id)
          .forNoKeyUpdate()
          .execute()
        const busy = await trx
          .selectFrom('runs')
          .select(COLUMNS)
          .where('project_id', '=', project.id)
          .where('kind', '=', 'ideas')
          .where('status', 'in', ['queued', 'running'])
          .executeTakeFirst()
        if (busy !== undefined) throw inFlightError(viewOf(busy))
        const last = await trx
          .selectFrom('runs')
          .select((eb) => eb.fn.max('number').as('n'))
          .where('project_id', '=', project.id)
          .where('kind', '=', 'ideas')
          .executeTakeFirst()
        const now = this.clock()
        const created = await trx
          .insertInto('runs')
          .values({
            task_id: null,
            project_id: project.id,
            kind: 'ideas',
            number: (last?.n ?? 0) + 1,
            status: 'queued',
            queued_at: now,
            created_at: now,
            ideas_note: note === '' ? null : note,
            started_by: requester.userId,
          })
          .returning(COLUMNS)
          .executeTakeFirstOrThrow()
        await publish(trx, { topic: 'run.queued', runId: created.id })
        await publishIdeasUpdated(trx, project.id)
        return viewOf(created)
      })
    } catch (error) {
      if (isInFlightRace(error)) {
        const run = await this.inFlight(project.id)
        if (run !== undefined) throw inFlightError(run)
      }
      throw error
    }
  }

  /** The project's requests, its ideas whatever their outcome, and the helps made for them. */
  async view(key: string): Promise<IdeasView> {
    const project = await this.project(key)
    const requests = await this.db
      .selectFrom('runs')
      .select(COLUMNS)
      .where('project_id', '=', project.id)
      .where('kind', '=', 'ideas')
      .orderBy('created_at', 'desc')
      .orderBy('number', 'desc')
      .execute()
    if (requests.length === 0) return { requests: [], ideas: [], helps: [] }
    return {
      requests: requests.map(viewOf),
      ideas: await ideasOf(this.db, project.id),
      helps: await this.helps.forProject(project.id, project.key),
    }
  }

  async settle(
    key: string,
    proposalId: string,
    variant: ProposalOutcome,
    requester: Requester = NO_REQUESTER,
  ): Promise<ProposalView> {
    const project = await this.project(key)
    return this.proposals.settleIdea(project.id, proposalId, variant, {}, requester)
  }

  async askHelp(
    key: string,
    proposalId: string,
    mode: string,
    requester: Requester = NO_REQUESTER,
  ): Promise<HelpView> {
    const project = await this.project(key)
    return this.helps.createForIdea(project.id, proposalId, mode, requester.userId)
  }
}

/** What a claim hands the runner: one ideas request to carry out. */
export interface IdeasWork {
  run: { id: string; number: number; note: string | null; worktree_path: string | null }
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
    note: string
    repo_path: string | null
    repo_kept: boolean
    github_repo: string
    base_branch: string
  }[]
}

const TOKEN_LIFETIME_MS = 4 * 3600_000

/**
 * The runner's side of an ideas request: claimed on its own routes, never by the main claim, so it
 * takes no spec or delivery slot. A failed or released run never keeps `queued_at` unless it is
 * queued again, and only a `queued` run is claimed.
 */
export class IdeaLane {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly bus: Bus,
    private readonly clock: () => Date,
    /** The machine the server answers for: a claim names its paths. */
    private readonly machineId: string,
  ) {}

  /** Takes the oldest queued ideas run, waiting up to `waitMs` for one. */
  async claim(runnerId: string, waitMs: number, registered = false): Promise<IdeasWork | null> {
    const first = await this.tryClaim(runnerId, registered)
    if (first !== null || waitMs === 0) return first
    await this.bus.next('run.queued', waitMs)
    return this.tryClaim(runnerId, registered)
  }

  private async tryClaim(runnerId: string, registered: boolean): Promise<IdeasWork | null> {
    return this.db.transaction().execute(async (trx) => {
      const claimant = registered ? await lockClaimant(trx, runnerId) : undefined
      if (claimant === null) return null
      const run = await trx
        .selectFrom('runs')
        .$if(claimant !== undefined, (query) => query.where(claimableRun(claimant!)))
        .select(['id', 'number', 'ideas_note', 'worktree_path', 'project_id'])
        .where('kind', '=', 'ideas')
        .where('status', '=', 'queued')
        .orderBy('created_at')
        .limit(1)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst()
      if (run === undefined || run.project_id === null) return null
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
      await publishIdeasUpdated(trx, run.project_id)
      return {
        run: {
          id: run.id,
          number: run.number,
          note: run.ideas_note,
          worktree_path: run.worktree_path,
        },
        project: { ...project, ...own(project.key) },
        links,
      }
    })
  }

  /** Records liveness, and names the runs to stop: not running, or not this runner's. */
  async heartbeat(runnerId: string, runIds: string[]): Promise<{ stop: string[] }> {
    if (runIds.length === 0) return { stop: [] }
    await this.db
      .updateTable('runs')
      .set({ last_heartbeat_at: this.clock() })
      .where('id', 'in', runIds)
      .where('kind', '=', 'ideas')
      .where('runner_id', '=', runnerId)
      .where('status', '=', 'running')
      .execute()
    const rows = await this.db
      .selectFrom('runs')
      .select(['id', 'status', 'runner_id'])
      .where('id', 'in', runIds)
      .where('kind', '=', 'ideas')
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
      .where('kind', '=', 'ideas')
      .executeTakeFirst()
    if (run?.status !== 'running')
      throw new ConflictError('Tokens are issued only for a running ideas run')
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
        .where('kind', '=', 'ideas')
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
      if (run.project_id !== null) await publishIdeasUpdated(trx, run.project_id)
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
        .where('kind', '=', 'ideas')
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
      if (run.project_id !== null) await publishIdeasUpdated(trx, run.project_id)
    })
  }

  /** Which of these run ids are ideas runs that have ended: their leftovers can be removed. */
  async ended(runIds: string[], holder?: string): Promise<string[]> {
    if (runIds.length === 0) return []
    const rows = await this.db
      .selectFrom('runs')
      .select('id')
      .$if(holder !== undefined, (query) => query.where('runner_id', '=', holder!))
      .where('id', 'in', runIds)
      .where('kind', '=', 'ideas')
      .where('status', 'in', ['succeeded', 'failed', 'cancelled'])
      .execute()
    return rows.map((row) => row.id)
  }
}
