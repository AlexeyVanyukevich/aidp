import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database, MemberRole } from '../../db/schema.js'
import { publish, publishRunLimitChange } from '../../shared/bus.js'
import type { BatchSuggest } from '../../shared/vocabulary.js'

export interface ProjectView {
  id: string
  key: string
  name: string
  repo_path: string
  repo_kept: boolean
  github_repo: string
  base_branch: string
  setup_command: string | null
  batch_suggest: BatchSuggest
  /** How many of its spec and delivery runs go at once. */
  run_limit: number
  /** Seconds the project's setup command and each test command may run. */
  test_timeout_seconds: number
  /** The image isolated runs use; null for the board's default. */
  run_image: string | null
  /** The names of the variables an isolated run's containers get. */
  container_env: string[]
  /** How its Claude Code processes sign in; null while nothing is chosen. A hosted board says `machine`. */
  claude_signin: 'machine' | 'account' | null
  /** The account chosen, never its token. */
  claude_account: { id: string; name: string } | null
}

/** What a project's run settings can be changed to. */
export type RunSettings = Partial<
  Pick<ProjectView, 'run_limit' | 'run_image' | 'container_env' | 'test_timeout_seconds'>
> & {
  claude_signin?: 'machine' | 'account'
  claude_account_id?: string | null
}

export interface TestCommandView {
  id: string
  name: string
  command: string
  is_default: boolean
}

export interface MemberView {
  user_id: string
  email: string | null
  role: MemberRole
}

export interface ProjectLinkView {
  key: string
  name: string
  note: string
}

export interface LessonView {
  id: string
  text: string
}

/** A project's spec lessons, in the order they were added. */
export function lessonsOf(db: Kysely<Database>, projectId: string): Promise<LessonView[]> {
  return db
    .selectFrom('project_lessons')
    .select(['id', 'text'])
    .where('project_id', '=', projectId)
    .orderBy('seq')
    .execute()
}

export interface ProjectWithLinks extends ProjectView {
  /** Whether a token is saved; the token itself is never read out. */
  has_github_token: boolean
  links: ProjectLinkView[]
  test_commands: TestCommandView[]
  lessons: LessonView[]
}

const COLUMNS = [
  'projects.id',
  'projects.key',
  'projects.name',
  'projects.github_repo',
  'projects.base_branch',
  'projects.setup_command',
  'projects.batch_suggest',
  'projects.run_limit',
  'projects.test_timeout_seconds',
  'projects.run_image',
  'projects.container_env',
  'projects.claude_signin',
] as const

/** The machine a repository answers for, and where it keeps a project's clone. */
export interface MachinePaths {
  machineId: string
  /** The folder of a project's kept clone, as the repository keeper names it. */
  folder(key: string): string
  /** A hosted board: no Claude sign-in is stored, and every view says `machine`. */
  hosted?: boolean
}

/** The machine of a server: its id, and its kept clones' folders from the repository keeper. */
export function machineOf(app: {
  config: { machineId: string; authMode?: string }
  repoKeeper: { folder(key: string): string }
}): MachinePaths {
  return {
    machineId: app.config.machineId,
    folder: (key) => app.repoKeeper.folder(key),
    hosted: app.config.authMode === 'hosted',
  }
}

/**
 * What a claim says of each project's path for one machine: its row's path with `repo_kept`
 * false, and with no row null with `repo_kept` true, the runner then using its own clone.
 */
export async function claimPaths(
  db: Kysely<Database>,
  machineId: string,
  keys: string[],
): Promise<(key: string) => { repo_path: string | null; repo_kept: boolean }> {
  const rows =
    keys.length === 0
      ? []
      : await db
          .selectFrom('project_paths')
          .innerJoin('projects', 'projects.id', 'project_paths.project_id')
          .select(['projects.key', 'project_paths.repo_path'])
          .where('project_paths.machine_id', '=', machineId)
          .where('projects.key', 'in', keys)
          .execute()
  const own = new Map(rows.map((row) => [row.key, row.repo_path]))
  return (key) => {
    const path = own.get(key) ?? null
    return { repo_path: path, repo_kept: path === null }
  }
}

type OwnPath = {
  own_path: string | null
  claude_signin: 'machine' | 'account' | null
  account_id: string | null
  account_name: string | null
}

/** A project as the machine sees it: its row's path, else the kept clone's folder. */
function viewOf<T extends { key: string } & OwnPath>(
  machine: MachinePaths,
  { own_path, account_id, account_name, claude_signin, ...row }: T,
): Omit<T, keyof OwnPath> & {
  repo_path: string
  repo_kept: boolean
  claude_signin: 'machine' | 'account' | null
  claude_account: { id: string; name: string } | null
} {
  const hosted = machine.hosted === true
  return {
    ...row,
    repo_path: own_path ?? machine.folder(row.key),
    repo_kept: own_path === null,
    claude_signin: hosted ? 'machine' : claude_signin,
    claude_account:
      !hosted && account_id !== null && account_name !== null
        ? { id: account_id, name: account_name }
        : null,
  }
}

const TEST_COMMAND_COLUMNS = ['id', 'name', 'command', 'is_default'] as const

/** The constraint that keeps a project's names unique ignoring case. */
const NAME_INDEX = 'project_test_commands_name'

/** Whether the database refused a name because another command of the project has it. */
export function isTakenName(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505' &&
    (error as { constraint?: string }).constraint === NAME_INDEX
  )
}

/** Whether the database refused a path because another project has it on this machine. */
export function isTakenPath(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505' &&
    (error as { constraint?: string }).constraint === 'project_paths_machine_repo_path_key'
  )
}

/**
 * Takes `FOR KEY SHARE` on the project of a task, in the transaction that is about to make a run
 * or a help for it, after the task's own lock. It conflicts only with a change of the project's
 * path (`FOR UPDATE`): that change waits for the new run or help and then sees it in flight, or
 * the run or help waits for the change and is made on the new path. Prioritise, a proposal and
 * task numbering lock the project `FOR NO KEY UPDATE`, which this never waits on.
 */
export async function lockProjectOfTask(trx: Transaction<Database>, taskId: string): Promise<void> {
  const task = await trx
    .selectFrom('tasks')
    .select('project_id')
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow()
  await trx
    .selectFrom('projects')
    .select('id')
    .where('id', '=', task.project_id)
    .forKeyShare()
    .execute()
}

export class ProjectRepository {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly machine: MachinePaths,
  ) {}

  /** Projects with this machine's path, if any, as `own_path`. */
  /** The same machine's repository on `db`, a transaction's for one. */
  on(db: Kysely<Database>): ProjectRepository {
    return new ProjectRepository(db, this.machine)
  }

  private projects(on: Kysely<Database> = this.db) {
    return on
      .selectFrom('projects')
      .leftJoin('project_paths', (join) =>
        join
          .onRef('project_paths.project_id', '=', 'projects.id')
          .on('project_paths.machine_id', '=', this.machine.machineId),
      )
      .leftJoin('claude_accounts', 'claude_accounts.id', 'projects.claude_account_id')
      .select(COLUMNS)
      .select([
        'project_paths.repo_path as own_path',
        'claude_accounts.id as account_id',
        'claude_accounts.name as account_name',
      ])
  }

  async list(): Promise<ProjectView[]> {
    const rows = await this.projects().orderBy('projects.key').execute()
    return rows.map((row) => viewOf(this.machine, row))
  }

  /** Every project with the projects it links to, each ordered by key. */
  async listWithLinks(memberOf?: string): Promise<ProjectWithLinks[]> {
    const mine = memberOf === undefined ? undefined : new Set(await this.memberProjectIds(memberOf))
    const projects = (
      await this.projects()
        .select(sql<boolean>`projects.github_token_enc is not null`.as('has_github_token'))
        .orderBy('projects.key')
        .execute()
    )
      .map((row) => viewOf(this.machine, row))
      .filter((project) => mine?.has(project.id) ?? true)
    const rows = (
      await this.db
        .selectFrom('project_links')
        .innerJoin('projects', 'projects.id', 'project_links.linked_project_id')
        .select([
          'project_links.project_id',
          'project_links.linked_project_id',
          'projects.key',
          'projects.name',
          'project_links.note',
        ])
        .orderBy('projects.key')
        .execute()
    ).filter((row) => mine?.has(row.linked_project_id) ?? true)
    const commands = await this.db
      .selectFrom('project_test_commands')
      .select(['project_id', ...TEST_COMMAND_COLUMNS])
      .orderBy(sql`lower(name)`)
      .execute()
    const lessons = await this.db
      .selectFrom('project_lessons')
      .select(['project_id', 'id', 'text'])
      .orderBy('seq')
      .execute()
    return projects.map((project) => ({
      ...project,
      lessons: lessons
        .filter((row) => row.project_id === project.id)
        .map(({ id, text }) => ({ id, text })),
      test_commands: commands
        .filter((row) => row.project_id === project.id)
        .map(({ project_id: _, ...command }) => command),
      links: rows
        .filter((row) => row.project_id === project.id)
        .map(({ key, name, note }) => ({ key, name, note })),
    }))
  }

  async memberProjectIds(userId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('project_members')
      .select('project_id')
      .where('user_id', '=', userId)
      .execute()
    return rows.map((row) => row.project_id)
  }

  /** The members of a project, the owner first. */
  members(projectId: string): Promise<MemberView[]> {
    return this.db
      .selectFrom('project_members')
      .innerJoin('users', 'users.id', 'project_members.user_id')
      .select(['users.id as user_id', 'users.email', 'project_members.role'])
      .where('project_members.project_id', '=', projectId)
      .orderBy('project_members.role', 'desc')
      .orderBy('users.email')
      .execute()
  }

  async memberRole(projectId: string, userId: string): Promise<MemberRole | undefined> {
    const row = await this.db
      .selectFrom('project_members')
      .select('role')
      .where('project_id', '=', projectId)
      .where('user_id', '=', userId)
      .executeTakeFirst()
    return row?.role
  }

  async userByEmail(email: string): Promise<{ id: string } | undefined> {
    return this.db
      .selectFrom('users')
      .select('id')
      .where((eb) => eb(eb.fn('lower', ['email']), '=', email.trim().toLowerCase()))
      .where('is_builtin', '=', false)
      .executeTakeFirst()
  }

  /** Whether the member was added: false when the user already belongs. */
  async addMember(projectId: string, userId: string): Promise<boolean> {
    const result = await this.db
      .insertInto('project_members')
      .values({ project_id: projectId, user_id: userId, role: 'member' })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst()
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0
  }

  async removeMember(projectId: string, userId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('project_members')
      .where('project_id', '=', projectId)
      .where('user_id', '=', userId)
      .executeTakeFirst()
    return Number(result.numDeletedRows) > 0
  }

  /** Whether a link was made: false when it already existed. */
  async addLink(projectId: string, linkedId: string, note: string): Promise<boolean> {
    const result = await this.db
      .insertInto('project_links')
      .values({ project_id: projectId, linked_project_id: linkedId, note })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst()
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0
  }

  async removeLink(projectId: string, linkedId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('project_links')
      .where('project_id', '=', projectId)
      .where('linked_project_id', '=', linkedId)
      .executeTakeFirst()
    return Number(result.numDeletedRows) > 0
  }

  /** The token, already encrypted; null removes it. */
  async setGithubToken(projectId: string, encrypted: string | null): Promise<void> {
    await this.db
      .updateTable('projects')
      .set({ github_token_enc: encrypted })
      .where('id', '=', projectId)
      .execute()
  }

  async byKey(key: string, on: Kysely<Database> = this.db): Promise<ProjectView | undefined> {
    const row = await this.projects(on).where('projects.key', '=', key).executeTakeFirst()
    return row === undefined ? undefined : viewOf(this.machine, row)
  }

  async accountExists(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('claude_accounts')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst()
    return row !== undefined
  }

  async keyTaken(key: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('projects')
      .select('key')
      .where('key', '=', key)
      .executeTakeFirst()
    return row !== undefined
  }

  /** Every project's key and path on this machine: the service compares them as paths, not as text. */
  async paths(): Promise<{ key: string; repo_path: string }[]> {
    const rows = await this.list()
    return rows.map(({ key, repo_path }) => ({ key, repo_path }))
  }

  /** Sets this machine's path for the project, or removes it with null. */
  async setPath(trx: Kysely<Database>, projectId: string, repoPath: string | null): Promise<void> {
    if (repoPath === null) {
      await trx
        .deleteFrom('project_paths')
        .where('project_id', '=', projectId)
        .where('machine_id', '=', this.machine.machineId)
        .execute()
      return
    }
    await trx
      .insertInto('project_paths')
      .values({ project_id: projectId, machine_id: this.machine.machineId, repo_path: repoPath })
      .onConflict((oc) =>
        oc.columns(['project_id', 'machine_id']).doUpdateSet({ repo_path: repoPath }),
      )
      .execute()
  }

  /**
   * Sets only the fields given, in one statement, in `trx` when one is given. A change of
   * `run_limit` is announced in the same transaction, one of its own when none is given.
   */
  update(
    key: string,
    changes: RunSettings & {
      setup_command?: string | null
      batch_suggest?: BatchSuggest
    },
    trx: Kysely<Database> = this.db,
  ): Promise<ProjectView | undefined> {
    const write = async (on: Kysely<Database>) => {
      if (Object.keys(changes).length > 0) {
        await on.updateTable('projects').set(changes).where('key', '=', key).execute()
      }
      return this.byKey(key, on)
    }
    if (changes.run_limit === undefined) return write(trx)
    const announced = async (on: Transaction<Database>) => {
      const before = await on
        .selectFrom('projects')
        .select(['id', 'run_limit'])
        .where('key', '=', key)
        .forNoKeyUpdate()
        .executeTakeFirst()
      const updated = await write(on)
      if (before !== undefined && before.run_limit !== changes.run_limit)
        await publishRunLimitChange(on, before.id)
      return updated
    }
    return trx.isTransaction
      ? announced(trx as Transaction<Database>)
      : trx.transaction().execute(announced)
  }

  /**
   * Runs `change` in one transaction holding the project's row `FOR UPDATE`: a run or help being
   * made for one of its tasks waits on it (`lockProjectOfTask`), and it on them. Undefined for an
   * unknown key.
   */
  locked<T>(
    key: string,
    change: (trx: Transaction<Database>, project: ProjectView) => Promise<T>,
  ): Promise<T | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const project = await this.projects(trx)
        .where('projects.key', '=', key)
        .modifyEnd(sql`for update of projects`)
        .executeTakeFirst()
      return project === undefined ? undefined : change(trx, viewOf(this.machine, project))
    })
  }

  /**
   * The key of a task of the project with something in flight that a change of its path would
   * strand: a run queued, running, paused or blocked, of any kind; a run whose cleanup the runner
   * has not yet claimed; a help queued or running. Undefined when there is none.
   */
  async inFlight(trx: Transaction<Database>, project: ProjectView): Promise<string | undefined> {
    const run = await trx
      .selectFrom('runs')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .select('tasks.number')
      .where('tasks.project_id', '=', project.id)
      .where((eb) =>
        eb.or([
          eb('runs.status', 'in', ['queued', 'running', 'paused', 'blocked']),
          eb('runs.pending', '=', 'cleanup'),
        ]),
      )
      .orderBy('tasks.number')
      .executeTakeFirst()
    const help = await trx
      .selectFrom('helps')
      .innerJoin('runs', 'runs.id', 'helps.run_id')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .select('tasks.number')
      .where('tasks.project_id', '=', project.id)
      .where('helps.status', 'in', ['queued', 'running'])
      .orderBy('tasks.number')
      .executeTakeFirst()
    const number = run?.number ?? help?.number
    if (number !== undefined) return `${project.key}-${number}`
    // An ideas run, or the help of an idea, has no task: it belongs to the project itself.
    const ideas = await trx
      .selectFrom('runs')
      .select(['runs.number', 'runs.kind'])
      .where('runs.project_id', '=', project.id)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('runs.kind', 'in', ['ideas', 'mockup']),
            eb('runs.status', 'in', ['queued', 'running']),
          ]),
          eb.and([
            eb('runs.kind', '=', 'help'),
            eb.exists(
              eb
                .selectFrom('helps')
                .select('helps.id')
                .whereRef('helps.run_id', '=', 'runs.id')
                .where('helps.status', 'in', ['queued', 'running']),
            ),
          ]),
        ]),
      )
      .orderBy('runs.number')
      .executeTakeFirst()
    if (ideas === undefined) return undefined
    if (ideas.kind === 'mockup') return `Mockup run ${ideas.number} of ${project.key}`
    return ideas.kind === 'ideas'
      ? `Ideas run ${ideas.number} of ${project.key}`
      : `A help of ${project.key}`
  }

  /** The key of the project with a path on this machine, for a refusal after a lost race. */
  async holderOf(repoPath: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('project_paths')
      .innerJoin('projects', 'projects.id', 'project_paths.project_id')
      .select('projects.key')
      .where('project_paths.machine_id', '=', this.machine.machineId)
      .where('project_paths.repo_path', '=', repoPath)
      .executeTakeFirst()
    return row?.key
  }

  /**
   * The project and its first default command, in one transaction; with `repoPath`, this
   * machine's row for it.
   */
  insert(
    input: Omit<
      ProjectView,
      | 'id'
      | 'batch_suggest'
      | 'repo_path'
      | 'repo_kept'
      | 'claude_signin'
      | 'claude_account'
      | keyof RunSettings
    >,
    command: string,
    ownerId: string,
    repoPath?: string,
  ): Promise<ProjectView> {
    return this.db.transaction().execute(async (trx) => {
      const { id } = await trx
        .insertInto('projects')
        .values(input)
        .returning('id')
        .executeTakeFirstOrThrow()
      if (repoPath !== undefined) await this.setPath(trx, id, repoPath)
      await trx
        .insertInto('project_test_commands')
        .values({ project_id: id, name: 'tests', command, is_default: true })
        .execute()
      await trx
        .insertInto('project_members')
        .values({ project_id: id, user_id: ownerId, role: 'owner' })
        .execute()
      const project = await this.byKey(input.key, trx)
      if (project === undefined) throw new Error('The project just inserted is gone')
      return project
    })
  }

  /** Adds the lesson in `trx`, which holds the project's row. */
  async addLesson(
    trx: Transaction<Database>,
    project: { id: string; key: string },
    text: string,
  ): Promise<LessonView> {
    const added = await trx
      .insertInto('project_lessons')
      .values({ project_id: project.id, text })
      .returning(['id', 'text'])
      .executeTakeFirstOrThrow()
    await publish(trx, { topic: 'project.updated', key: project.key })
    return added
  }

  updateLesson(
    project: { id: string; key: string },
    id: string,
    text: string,
  ): Promise<LessonView | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('project_lessons')
        .set({ text })
        .where('project_id', '=', project.id)
        .where('id', '=', id)
        .returning(['id', 'text'])
        .executeTakeFirst()
      if (updated !== undefined) await publish(trx, { topic: 'project.updated', key: project.key })
      return updated
    })
  }

  /** Whether the project had the lesson. */
  deleteLesson(project: { id: string; key: string }, id: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const result = await trx
        .deleteFrom('project_lessons')
        .where('project_id', '=', project.id)
        .where('id', '=', id)
        .executeTakeFirst()
      const deleted = Number(result.numDeletedRows) > 0
      if (deleted) await publish(trx, { topic: 'project.updated', key: project.key })
      return deleted
    })
  }

  async testCommands(projectId: string): Promise<TestCommandView[]> {
    return this.db
      .selectFrom('project_test_commands')
      .select(TEST_COMMAND_COLUMNS)
      .where('project_id', '=', projectId)
      .orderBy(sql`lower(name)`)
      .execute()
  }

  testCommand(projectId: string, id: string): Promise<TestCommandView | undefined> {
    return this.db
      .selectFrom('project_test_commands')
      .select(TEST_COMMAND_COLUMNS)
      .where('project_id', '=', projectId)
      .where('id', '=', id)
      .executeTakeFirst()
  }

  /** Whether another command of the project has the name, ignoring case. */
  async nameTaken(projectId: string, name: string, exceptId?: string): Promise<boolean> {
    let query = this.db
      .selectFrom('project_test_commands')
      .select('id')
      .where('project_id', '=', projectId)
      .where(sql<boolean>`lower(name) = lower(${name})`)
    if (exceptId !== undefined) query = query.where('id', '<>', exceptId)
    return (await query.executeTakeFirst()) !== undefined
  }

  addTestCommand(
    project: { id: string; key: string },
    name: string,
    command: string,
  ): Promise<TestCommandView> {
    return this.db.transaction().execute(async (trx) => {
      const added = await trx
        .insertInto('project_test_commands')
        .values({ project_id: project.id, name, command })
        .returning(TEST_COMMAND_COLUMNS)
        .executeTakeFirstOrThrow()
      await publish(trx, { topic: 'project.updated', key: project.key })
      return added
    })
  }

  /** Sets the fields given; `is_default` moves the default here, clearing the old one. */
  updateTestCommand(
    project: { id: string; key: string },
    id: string,
    changes: { name?: string; command?: string; is_default?: true },
  ): Promise<TestCommandView | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const { is_default, ...fields } = changes
      if (is_default === true) {
        await trx
          .updateTable('project_test_commands')
          .set({ is_default: false })
          .where('project_id', '=', project.id)
          .where('is_default', '=', true)
          .where('id', '<>', id)
          .execute()
      }
      const updated = await trx
        .updateTable('project_test_commands')
        .set({ ...fields, ...(is_default === true ? { is_default: true } : {}) })
        .where('project_id', '=', project.id)
        .where('id', '=', id)
        .returning(TEST_COMMAND_COLUMNS)
        .executeTakeFirst()
      if (updated !== undefined) await publish(trx, { topic: 'project.updated', key: project.key })
      return updated
    })
  }

  /** 'default' when the command is the project's default and stays; 'missing' when not found. */
  deleteTestCommand(
    project: { id: string; key: string },
    id: string,
  ): Promise<'deleted' | 'default' | 'missing'> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('project_test_commands')
        .select('is_default')
        .where('project_id', '=', project.id)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
      if (row === undefined) return 'missing' as const
      if (row.is_default) return 'default' as const
      const chosen = await trx
        .selectFrom('tasks')
        .select('id')
        .where('test_command_id', '=', id)
        .execute()
      await trx.deleteFrom('project_test_commands').where('id', '=', id).execute()
      await publishAll(trx, project.key, chosen)
      return 'deleted' as const
    })
  }
}

async function publishAll(
  trx: Transaction<Database>,
  key: string,
  tasks: { id: string }[],
): Promise<void> {
  await publish(trx, { topic: 'project.updated', key })
  for (const task of tasks) await publish(trx, { topic: 'task.updated', taskId: task.id })
}
