import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { newToken } from '../../shared/tokens.js'
import {
  isTakenRunnerName,
  listedProjects,
  replaceProjects,
  runnerRows,
} from './registration.repository.js'
import { countEnding, endWork } from './endings.js'
import { CONNECTED_MS, publishRunnerChange } from './waiting.js'

/** `all`, or the keys of some of the owner's projects. */
export type ServedProjects = 'all' | string[]

export interface RunnerView {
  id: string
  name: string
  projects: ServedProjects
  /** Whether its runs may use a Claude Code newer than the tested series. */
  allow_untested: boolean
  connected: boolean
  last_seen_at: string | null
  /** The unfinished runs it holds, which removing it would fail. */
  unfinished_runs: number
}

const NAME_LIMIT = 60

/** A user's own runners on a hosted board; another user's reads as one that does not exist. */
export class RegistrationService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date,
  ) {}

  async list(ownerId: string): Promise<RunnerView[]> {
    return this.views(ownerId)
  }

  /** Answers the key this once: only its hash is stored. */
  async create(
    ownerId: string,
    input: { name: string; projects: ServedProjects; allow_untested?: boolean },
  ): Promise<{ runner: RunnerView; key: string }> {
    const name = trimmedName(input.name)
    const { token, hash } = newToken()
    const id = await this.unlessTaken(() =>
      this.db.transaction().execute(async (trx) => {
        const projectIds = await this.projectIds(trx, ownerId, input.projects)
        const row = await trx
          .insertInto('runners')
          .values({
            owner_id: ownerId,
            name,
            key_hash: hash,
            all_projects: input.projects === 'all',
            allow_untested: input.allow_untested ?? false,
            created_at: this.clock(),
            last_seen_at: null,
            removed_at: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        await replaceProjects(trx, row.id, projectIds)
        return row.id
      }),
    )
    return { runner: await this.view(ownerId, id), key: token }
  }

  async update(
    ownerId: string,
    id: string,
    input: { name?: string; projects?: ServedProjects; allow_untested?: boolean },
  ): Promise<RunnerView> {
    const name = input.name === undefined ? undefined : trimmedName(input.name)
    await this.unlessTaken(() =>
      this.db.transaction().execute(async (trx) => {
        await this.owned(trx, ownerId, id)
        if (name !== undefined)
          await trx.updateTable('runners').set({ name }).where('id', '=', id).execute()
        if (input.allow_untested !== undefined)
          await trx
            .updateTable('runners')
            .set({ allow_untested: input.allow_untested })
            .where('id', '=', id)
            .execute()
        if (input.projects !== undefined) {
          const projectIds = await this.projectIds(trx, ownerId, input.projects)
          await trx
            .updateTable('runners')
            .set({ all_projects: input.projects === 'all' })
            .where('id', '=', id)
            .execute()
          await replaceProjects(trx, id, projectIds)
        }
      }),
    )
    await publishRunnerChange(this.db, ownerId, this.clock())
    return this.view(ownerId, id)
  }

  /**
   * Refuses its key from that moment and ends what it carries. The row stays, so the runs it held
   * still name it.
   */
  async remove(ownerId: string, id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await this.owned(trx, ownerId, id)
      await trx
        .updateTable('runners')
        .set({ removed_at: this.clock() })
        .where('id', '=', id)
        .execute()
      await endWork(trx, { runnerId: id }, this.clock())
      await publishRunnerChange(trx, ownerId, this.clock())
    })
  }

  /** Locks the owner's runner, so a claim of its own waits out the change. */
  private async owned(trx: Transaction<Database>, ownerId: string, id: string): Promise<void> {
    const row = await trx
      .selectFrom('runners')
      .select('id')
      .where('id', '=', id)
      .where('owner_id', '=', ownerId)
      .where('removed_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (row === undefined) throw new NotFoundError('No such runner')
  }

  /** The ids of the listed keys: a project the user is not in reads as one that does not exist. */
  private async projectIds(
    trx: Transaction<Database>,
    ownerId: string,
    projects: ServedProjects,
  ): Promise<string[]> {
    if (projects === 'all') return []
    const rows = await trx
      .selectFrom('projects')
      .innerJoin('project_members', 'project_members.project_id', 'projects.id')
      .select(['projects.id', 'projects.key'])
      .where('project_members.user_id', '=', ownerId)
      .where('projects.key', 'in', projects)
      .execute()
    const unknown = projects.find((key) => !rows.some((row) => row.key === key))
    if (unknown !== undefined) throw new NotFoundError(`No project ${unknown}`)
    return rows.map((row) => row.id)
  }

  private async unlessTaken<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write()
    } catch (error) {
      if (!isTakenRunnerName(error)) throw error
      throw new ConflictError('You have a runner with this name already', { field: 'name' })
    }
  }

  private async view(ownerId: string, id: string): Promise<RunnerView> {
    const [view] = await this.views(ownerId, id)
    if (view === undefined) throw new NotFoundError('No such runner')
    return view
  }

  private async views(ownerId: string, id?: string): Promise<RunnerView[]> {
    const rows = await runnerRows(this.db, ownerId, id)
    const listed = await listedProjects(
      this.db,
      ownerId,
      rows.map((row) => row.id),
    )
    const now = this.clock().getTime()
    const unfinished = await Promise.all(
      rows.map((row) => countEnding(this.db, { runnerId: row.id })),
    )
    return rows.map((row, index) => ({
      id: row.id,
      name: row.name,
      projects: row.all_projects
        ? 'all'
        : listed.filter((item) => item.runner_id === row.id).map((item) => item.key),
      allow_untested: row.allow_untested,
      connected: row.last_seen_at !== null && now - row.last_seen_at.getTime() <= CONNECTED_MS,
      last_seen_at: row.last_seen_at?.toISOString() ?? null,
      unfinished_runs: unfinished[index] ?? 0,
    }))
  }
}

function trimmedName(raw: string): string {
  const name = raw.trim()
  if (name.length === 0 || [...name].length > NAME_LIMIT)
    throw new ValidationError(`A name is 1 to ${NAME_LIMIT} characters`, { field: 'name' })
  return name
}
