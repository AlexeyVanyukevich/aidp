import type { Kysely, Transaction } from 'kysely'
import type { Database, ProjectCommands } from '../../db/schema.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { queueSpecRun } from '../specs/spec.service.js'
import { moveTask } from '../tasks/task.moves.js'
import type { TaskRepository } from '../tasks/task.repository.js'
import type { ProjectRepository, ProjectView } from './project.repository.js'
import type { RepoKeeper } from './repo-keeper.js'
import type { OriginState, StartReads, Unpushed } from './start-git.js'

export const START_TITLE = 'Start the project'
const DESCRIPTION_LIMIT = 100_000

export interface StartView {
  state: 'open_task' | OriginState['state']
  /** origin's branches, when it has some but not the base. */
  branches: string[]
  /** The key of the Start task that is not done, in `open_task`. */
  task: string | null
  unpushed: Unpushed | null
}

const view = (state: StartView['state'], rest: Partial<StartView> = {}): StartView => ({
  state,
  branches: [],
  task: null,
  unpushed: null,
  ...rest,
})

export class StartService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly projects: ProjectRepository,
    private readonly tasks: TaskRepository,
    private readonly keeper: RepoKeeper,
    private readonly reads: StartReads,
    private readonly clock: () => Date,
  ) {}

  private async project(key: string): Promise<ProjectView> {
    const project = await this.projects.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    return project
  }

  /** Whether Start the project is offered, and why not: origin is read at the time of asking. */
  async read(key: string): Promise<StartView> {
    const project = await this.project(key)
    const open = await openStartTask(this.db, project)
    if (open !== undefined) return view('open_task', { task: open })
    let path = project.repo_path
    if (project.repo_kept) {
      try {
        path = await this.keeper.ensure(project.key, project.github_repo)
      } catch {
        return view('unknown')
      }
    }
    const { state, ...rest } = await this.reads.read(path, project.base_branch, !project.repo_kept)
    return view(state, rest)
  }

  /**
   * Makes the Start task and queues its first spec run; nothing is pushed. git is read first, so
   * no call runs while the project's row is held, under which a second request is refused.
   */
  async start(key: string, description: string, requester: string | null): Promise<string> {
    if (description.trim() === '' || description.length > DESCRIPTION_LIMIT)
      throw new ValidationError('Say what the project is for, in at most 100,000 characters', {
        field: 'description_md',
      })
    const found = await this.read(key)
    if (found.state !== 'offered') throw notOffered(found)
    const project = await this.project(key)
    return this.db.transaction().execute(async (trx) => {
      const { setup_command } = await trx
        .selectFrom('projects')
        .select('setup_command')
        .where('id', '=', project.id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow()
      const open = await openStartTask(trx, project)
      if (open !== undefined) throw notOffered(view('open_task', { task: open }))
      const id = await this.tasks.insert(
        project.id,
        { title: START_TITLE, description_md: description, createdBy: requester },
        trx,
      )
      const settings = await settingsOf(trx, project.id, setup_command)
      await trx
        .updateTable('tasks')
        .set({ start: true, start_settings: JSON.stringify(settings) })
        .where('id', '=', id)
        .execute()
      await moveTask(trx, id, 'draft_spec')
      await queueSpecRun(trx, id, { baseVersion: null, note: null }, this.clock(), requester)
      return id
    })
  }
}

const notOffered = (found: StartView) =>
  new ConflictError('Start the project is not offered', { reason: 'not_offered', ...found })

/** The project's setup command and test commands as they stand, the commands ordered by name. */
export async function settingsOf(
  trx: Transaction<Database>,
  projectId: string,
  setup: string | null,
): Promise<ProjectCommands> {
  const rows = await trx
    .selectFrom('project_test_commands')
    .select(['name', 'command', 'is_default'])
    .where('project_id', '=', projectId)
    .orderBy('name')
    .execute()
  return {
    setup,
    tests: rows.map((row) => ({
      name: row.name,
      command: row.command,
      default: row.is_default,
    })),
  }
}

/** The key of the project's Start task in any state but Done. */
async function openStartTask(
  db: Kysely<Database>,
  project: { id: string; key: string },
): Promise<string | undefined> {
  const task = await db
    .selectFrom('tasks')
    .select('number')
    .where('project_id', '=', project.id)
    .where('start', '=', true)
    .where('state', '!=', 'done')
    .orderBy('number')
    .executeTakeFirst()
  return task === undefined ? undefined : `${project.key}-${task.number}`
}
