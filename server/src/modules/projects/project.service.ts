import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { countEnding, endWork } from '../runners/endings.js'
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors.js'
import { GithubError } from '../github/client.js'
import { GhFailedError, type Github } from '../github/resolver.js'
import { encryptSecret } from '../github/secrets.js'
import {
  isTakenName,
  isTakenPath,
  lessonsOf,
  type LessonView,
  type MemberView,
  ProjectRepository,
  type ProjectView,
  type ProjectWithLinks,
  type RunSettings,
  type TestCommandView,
} from './project.repository.js'
import type { BatchSuggest } from '../../shared/vocabulary.js'
import { matchesGithubRepo, type RepoInspector } from './repo-inspector.js'
import { KeeperError, type KeeperFailure, type RepoKeeper } from './repo-keeper.js'
import {
  normalizeRepoPath,
  realPathRules,
  samePath,
  storedForm,
  type PathRules,
} from './repo-path.js'

/** What registration does not take: the board sets it, or a later PATCH does. */
type Unregistered =
  | 'id'
  | 'setup_command'
  | 'batch_suggest'
  | 'repo_path'
  | 'repo_kept'
  | 'claude_signin'
  | 'claude_account'
  | keyof RunSettings

const MAX_LESSONS = 30
const MAX_LESSON_LENGTH = 500
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A lesson's text as it is kept: trimmed, then 1 to 500 characters. */
function lessonText(given: string): string {
  const text = given.trim()
  if (text.length === 0 || text.length > MAX_LESSON_LENGTH) {
    throw new ValidationError(`A lesson must be 1 to ${MAX_LESSON_LENGTH} characters`, {
      field: 'text',
    })
  }
  return text
}

/** What saving a project's GitHub token needs. */
export interface TokenDeps {
  github: Pick<Github, 'checkToken'>
  /** Unset, no token can be saved. */
  secretsKey: Buffer | undefined
  log: { warn(obj: object, msg: string): void }
}

export class ProjectService {
  constructor(
    private readonly repository: ProjectRepository,
    private readonly inspector: RepoInspector,
    private readonly keeper: RepoKeeper,
    private readonly paths: PathRules = realPathRules,
    private readonly tokens?: TokenDeps,
  ) {}

  /**
   * Saves the token, encrypted, once GitHub has answered for the project's repository with it.
   * With `ownerOnly`, the actor's id in `hosted` mode, only the owner may.
   */
  async saveGithubToken(key: string, given: string, ownerOnly?: string): Promise<void> {
    const project = await this.tokenProject(key, ownerOnly)
    const token = given.trim()
    if (token.length === 0 || token.length > 255) {
      throw new ValidationError('The token must be 1 to 255 characters', { field: 'token' })
    }
    if (this.tokens?.secretsKey === undefined) {
      throw new ConflictError('No token can be saved: SECRETS_KEY is not set', {
        reason: 'no_secrets_key',
      })
    }
    try {
      await this.tokens.github.checkToken(project.github_repo, token)
    } catch (error) {
      if (!(error instanceof GithubError)) throw error
      this.tokens.log.warn(
        { command: error.command, stderr: error.message },
        'a GitHub call failed',
      )
      if (error.status === 401 || error.status === 403 || error.status === 404) {
        throw new ValidationError('GitHub refused the token for this repository', {
          field: 'token',
          reason: 'token_refused',
        })
      }
      throw new GhFailedError('gh failed', { stderr: error.message, command: error.command })
    }
    await this.repository.setGithubToken(project.id, encryptSecret(token, this.tokens.secretsKey))
  }

  async removeGithubToken(key: string, ownerOnly?: string): Promise<void> {
    const project = await this.tokenProject(key, ownerOnly)
    await this.repository.setGithubToken(project.id, null)
  }

  /** The count and the insert are one transaction holding the project's row. */
  async addLesson(key: string, given: string): Promise<LessonView> {
    const text = lessonText(given)
    const added = await this.repository.locked(key, async (trx, project) => {
      if ((await lessonsOf(trx, project.id)).length >= MAX_LESSONS) {
        throw new ValidationError(`${key} already holds ${MAX_LESSONS} lessons`, {
          field: 'text',
          reason: 'lesson_limit',
        })
      }
      return this.repository.addLesson(trx, project, text)
    })
    if (added === undefined) throw new NotFoundError(`No project ${key}`)
    return added
  }

  async updateLesson(key: string, id: string, given: string): Promise<LessonView> {
    const text = lessonText(given)
    const project = await this.lessonProject(key, id)
    const updated = await this.repository.updateLesson(project, id, text)
    if (updated === undefined) throw new NotFoundError(`No lesson ${id} in ${key}`)
    return updated
  }

  async removeLesson(key: string, id: string): Promise<void> {
    const project = await this.lessonProject(key, id)
    if (!(await this.repository.deleteLesson(project, id))) {
      throw new NotFoundError(`No lesson ${id} in ${key}`)
    }
  }

  /** The project of a lesson's URL; an id that is no UUID names no lesson. */
  private async lessonProject(key: string, id: string): Promise<ProjectView> {
    const project = await this.repository.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    if (!UUID.test(id)) throw new NotFoundError(`No lesson ${id} in ${key}`)
    return project
  }

  private async tokenProject(key: string, ownerOnly?: string): Promise<ProjectView> {
    const project = await this.repository.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    if (
      ownerOnly !== undefined &&
      (await this.repository.memberRole(project.id, ownerOnly)) !== 'owner'
    ) {
      throw new ForbiddenError('Only the owner of a project manages its GitHub token')
    }
    return project
  }

  /** With `memberOf`, only the projects that user belongs to. */
  list(memberOf?: string): Promise<ProjectWithLinks[]> {
    return this.repository.listWithLinks(memberOf)
  }

  /**
   * With `scopedTo`, the actor's id in `hosted` mode: both projects must be theirs, and a target
   * that is not is answered as one that does not exist.
   */
  async addLink(key: string, target: string, note: string, scopedTo?: string): Promise<void> {
    const project = await this.repository.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    // The note is checked here, not in the schema, so the refusal names its field.
    if (note.trim() === '' || note.length > 500) {
      throw new ValidationError('The note must be 1 to 500 characters, not blank', {
        field: 'note',
      })
    }
    if (target === key) {
      throw new ValidationError('A project cannot link to itself', { field: 'target' })
    }
    const linked = await this.repository.byKey(target)
    if (scopedTo !== undefined) {
      if (
        linked === undefined ||
        (await this.repository.memberRole(linked.id, scopedTo)) === undefined
      ) {
        throw new NotFoundError(`No project ${target}`)
      }
    }
    if (linked === undefined) {
      throw new ValidationError(`No project ${target}`, { field: 'target' })
    }
    if (!(await this.repository.addLink(project.id, linked.id, note))) {
      throw new ValidationError(`${key} already links to ${target}`, { field: 'target' })
    }
  }

  async removeLink(key: string, target: string, scopedTo?: string): Promise<void> {
    const project = await this.repository.byKey(key)
    const linked = await this.repository.byKey(target)
    if (project === undefined || linked === undefined) throw new NotFoundError('No such link')
    if (
      scopedTo !== undefined &&
      (await this.repository.memberRole(linked.id, scopedTo)) === undefined
    ) {
      throw new NotFoundError('No such link')
    }
    if (!(await this.repository.removeLink(project.id, linked.id))) {
      throw new NotFoundError('No such link')
    }
  }

  async members(key: string): Promise<MemberView[]> {
    const project = await this.repository.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    return this.repository.members(project.id)
  }

  /** Only the project's owner adds: another member is forbidden. */
  async addMember(key: string, actorId: string, email: string): Promise<MemberView> {
    const project = await this.ownedBy(key, actorId)
    const user = await this.repository.userByEmail(email)
    if (user === undefined) throw new NotFoundError('No account for that email')
    if (!(await this.repository.addMember(project.id, user.id))) {
      throw new ConflictError('That person already belongs to the project')
    }
    const added = (await this.repository.members(project.id)).find((m) => m.user_id === user.id)
    return added ?? { user_id: user.id, email, role: 'member' }
  }

  /** How many runs removing the member would fail; only the owner may ask. */
  async unfinishedRuns(
    db: Kysely<Database>,
    key: string,
    actorId: string,
    userId: string,
  ): Promise<{ unfinished_runs: number }> {
    const project = await this.ownedBy(key, actorId)
    if ((await this.repository.memberRole(project.id, userId)) === undefined)
      throw new NotFoundError('No such member')
    return { unfinished_runs: await countEnding(db, { projectId: project.id, userId }) }
  }

  /** On a hosted board the member's unfinished runs of the project end with the membership. */
  async removeMember(
    key: string,
    actorId: string,
    userId: string,
    ending?: { db: Kysely<Database>; now: Date },
  ): Promise<void> {
    const project = await this.ownedBy(key, actorId)
    const role = await this.repository.memberRole(project.id, userId)
    if (role === 'owner') {
      throw new ValidationError('The owner of a project cannot be removed', { field: 'userId' })
    }
    if (ending === undefined) {
      if (!(await this.repository.removeMember(project.id, userId)))
        throw new NotFoundError('No such member')
      return
    }
    await ending.db.transaction().execute(async (trx) => {
      // Deleted first: the row's lock makes a claim in flight finish before the work is read.
      if (!(await this.repository.on(trx).removeMember(project.id, userId)))
        throw new NotFoundError('No such member')
      await endWork(trx, { projectId: project.id, userId }, ending.now)
    })
  }

  private async ownedBy(key: string, actorId: string): Promise<ProjectView> {
    const project = await this.repository.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    if ((await this.repository.memberRole(project.id, actorId)) !== 'owner') {
      throw new ForbiddenError('Only the owner of a project manages its members')
    }
    return project
  }

  /**
   * Checked here rather than on the first run: a wrong path or a test command that does not
   * exist would otherwise surface as a failed run, after tokens were spent finding out.
   */
  async create(
    body: Omit<ProjectView, Unregistered> & {
      repo_path?: string | undefined
      setup_command?: string | null
    },
    ownerId: string,
  ): Promise<ProjectView> {
    const setupCommand = blankToNull(body.setup_command)
    if (await this.repository.keyTaken(body.key)) {
      throw new ValidationError('A project already uses this key', { field: 'key' })
    }
    if (body.repo_path === undefined) return this.createKept({ ...body }, setupCommand, ownerId)
    const repoPath = await this.usablePath(body.repo_path)
    const repo = await this.inspector.inspect(repoPath)
    if (!repo.isGitRepo) {
      throw new ValidationError('repo_path is not a git repository', {
        field: 'repo_path',
        reason: 'not_git',
      })
    }
    if (!matchesGithubRepo(repo.remotes, body.github_repo)) {
      throw new ValidationError('No remote of that repository points at github_repo', {
        field: 'github_repo',
        reason: 'remote_mismatch',
        remotes: repo.remotes,
      })
    }
    if (setupCommand !== null)
      await this.resolves(setupCommand, repoPath, 'setup_command', 'The setup command')
    // `npm test` is not checked: the repository may not have been set up yet.
    try {
      return await this.repository.insert(
        { ...omitPath(body), setup_command: setupCommand },
        'npm test',
        ownerId,
        repoPath,
      )
    } catch (error) {
      throw await this.lostPathRace(error, repoPath)
    }
  }

  /** A project whose clone the board keeps: made (or reused) first, the setup command checked in it. */
  private async createKept(
    body: Omit<ProjectView, Unregistered>,
    setupCommand: string | null,
    ownerId: string,
  ): Promise<ProjectView> {
    const path = await this.ensureKept(body.key, body.github_repo)
    if (setupCommand !== null) {
      await this.inKeptBase(path, body.base_branch, 'setup_command', (dir) =>
        this.resolves(setupCommand, dir, 'setup_command', 'The setup command'),
      )
    }
    try {
      return await this.repository.insert(
        { ...body, setup_command: setupCommand },
        'npm test',
        ownerId,
      )
    } catch (error) {
      throw await this.lostPathRace(error, path)
    }
  }

  /** The kept clone of `key`, made or reused; a refusal is named on its field. */
  private async ensureKept(key: string, githubRepo: string): Promise<string> {
    try {
      return await this.keeper.ensure(key, githubRepo)
    } catch (error) {
      if (error instanceof KeeperError) throw refusal(error.failure, 'github_repo')
      throw error
    }
  }

  /** `check` in a throwaway worktree of the clone's fresh base; a git refusal is named on `field`. */
  private async inKeptBase<T>(
    path: string,
    base: string,
    field: string,
    check: (directory: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.keeper.inBase(path, base, check)
    } catch (error) {
      if (error instanceof KeeperError) throw refusal(error.failure, field)
      throw error
    }
  }

  /**
   * The canonical form of a repository path the owner gave, refused on `repo_path` when it is not
   * absolute on this OS (`not_absolute`), when another project already has it (`taken`, naming
   * that project; compared with each stored path's real path where it still resolves, and with
   * its text where it does not), or when it names no folder (`not_a_directory`). The taken check
   * comes before the last, so a path a project keeps after its clone went is still taken.
   */
  private async usablePath(raw: string, exceptKey?: string): Promise<string> {
    const normal = normalizeRepoPath(raw, this.paths)
    if ('reason' in normal) {
      throw new ValidationError('repo_path is not an absolute path on this machine', {
        field: 'repo_path',
        reason: normal.reason,
      })
    }
    for (const stored of await this.repository.paths()) {
      if (stored.key === exceptKey) continue
      if (samePath(storedForm(stored.repo_path, this.paths), normal.path, this.paths.platform))
        throw new ValidationError(`${stored.key} already uses that repository`, {
          field: 'repo_path',
          reason: 'taken',
          key: stored.key,
        })
    }
    if (!normal.directory) {
      throw new ValidationError('repo_path names no folder', {
        field: 'repo_path',
        reason: 'not_a_directory',
      })
    }
    return normal.path
  }

  /**
   * Sets the setup command (cleared by null or a blank value), how a batch is suggested, and the
   * repository path. A new path is checked as registration checks one, and the project's setup
   * and test commands must resolve in it; it is refused while anything of the project is in
   * flight. All of it in one transaction holding the project's row, checked before any write.
   */
  async update(
    key: string,
    body: {
      setup_command?: string | null | undefined
      batch_suggest?: BatchSuggest | undefined
      repo_path?: string | null | undefined
      run_limit?: number | undefined
      test_timeout_seconds?: number | undefined
      run_image?: string | null | undefined
      container_env?: string[] | undefined
      claude_signin?: 'machine' | 'account' | undefined
      claude_account_id?: string | undefined
    },
  ): Promise<ProjectView> {
    const raw = body.repo_path
    const first = await this.repository.byKey(key)
    if (first === undefined) throw new NotFoundError(`No project ${key}`)
    if (raw === undefined || (raw === null && first.repo_kept)) {
      if (first.repo_kept) await this.ensureKept(key, first.github_repo)
      const updated = await this.repository.update(key, await this.otherChanges(body, first))
      if (updated === undefined) throw new NotFoundError(`No project ${key}`)
      return updated
    }
    // The clone is made before the project's row is locked: it can take minutes, and a run or
    // help being made for the project waits on that lock. Reusing a folder is idempotent.
    const keptPath = raw === null ? await this.ensureKept(key, first.github_repo) : undefined
    const result = await this.repository.locked(key, async (trx, project) => {
      const repoPath = keptPath ?? (await this.usablePath(raw as string, key))
      // A switch to the board's clone drops this machine's row, whatever the row says.
      const same =
        keptPath === undefined &&
        samePath(storedForm(project.repo_path, this.paths), repoPath, this.paths.platform)
      const changes: Parameters<ProjectRepository['update']>[1] = {}
      let wrote = false
      let target: ProjectView = project
      if (!same) {
        const task = await this.repository.inFlight(trx, project)
        if (task !== undefined)
          throw new ConflictError(`${task} has a run in flight`, {
            reason: 'run_in_flight',
            task,
          })
        if (keptPath === undefined) {
          await this.checkNewPath(project, repoPath, body.setup_command === undefined)
        } else {
          await this.checkKeptSwitch(project, keptPath, body.setup_command === undefined)
        }
        try {
          await this.repository.setPath(trx, project.id, keptPath === undefined ? repoPath : null)
        } catch (error) {
          throw await this.lostPathRace(error, repoPath)
        }
        wrote = true
        target = { ...project, repo_path: repoPath, repo_kept: keptPath !== undefined }
      }
      Object.assign(changes, await this.otherChanges(body, target))
      if (!wrote && Object.keys(changes).length === 0) return project
      try {
        return await this.repository.update(key, changes, trx)
      } catch (error) {
        throw await this.lostPathRace(error, repoPath)
      }
    })
    if (result === undefined) throw new NotFoundError(`No project ${key}`)
    return result
  }

  /** `account` needs the id of an existing account; `machine` takes none and clears it. */
  private async signinChange(body: {
    claude_signin?: 'machine' | 'account' | undefined
    claude_account_id?: string | undefined
  }): Promise<{ claude_signin: 'machine' | 'account'; claude_account_id: string | null }> {
    const id = body.claude_account_id
    if (body.claude_signin === 'account') {
      if (id === undefined || !(await this.repository.accountExists(id))) {
        throw new ValidationError('Choose an existing Claude account', {
          field: 'claude_account_id',
        })
      }
      return { claude_signin: 'account', claude_account_id: id }
    }
    if (id !== undefined || body.claude_signin === undefined) {
      throw new ValidationError('A Claude account goes with claude_signin account only', {
        field: 'claude_account_id',
      })
    }
    return { claude_signin: 'machine', claude_account_id: null }
  }

  /** Every change of a PATCH but the path, the setup command checked where `project` is. */
  private async otherChanges(
    body: {
      setup_command?: string | null | undefined
      batch_suggest?: BatchSuggest | undefined
      run_limit?: number | undefined
      test_timeout_seconds?: number | undefined
      run_image?: string | null | undefined
      container_env?: string[] | undefined
      claude_signin?: 'machine' | 'account' | undefined
      claude_account_id?: string | undefined
    },
    project: ProjectView,
  ): Promise<RunSettings & { setup_command?: string | null; batch_suggest?: BatchSuggest }> {
    const changes: RunSettings & {
      setup_command?: string | null
      batch_suggest?: BatchSuggest
    } = {}
    if (body.claude_signin !== undefined || body.claude_account_id !== undefined) {
      Object.assign(changes, await this.signinChange(body))
    }
    if (body.container_env !== undefined)
      changes.container_env = checkContainerEnv(body.container_env)
    if (body.run_limit !== undefined) changes.run_limit = body.run_limit
    if (body.test_timeout_seconds !== undefined)
      changes.test_timeout_seconds = body.test_timeout_seconds
    if (body.run_image !== undefined) changes.run_image = body.run_image
    if (body.setup_command !== undefined) {
      const setupCommand = blankToNull(body.setup_command)
      if (setupCommand !== null) await this.checkSetupCommand(setupCommand, project)
      changes.setup_command = setupCommand
    }
    if (body.batch_suggest !== undefined) changes.batch_suggest = body.batch_suggest
    return changes
  }

  /**
   * A switch to the board's kept clone, refused on `repo_path` as `checkNewPath` is, the commands
   * checked in a throwaway worktree of the clone's fresh base.
   */
  private async checkKeptSwitch(
    project: ProjectView,
    keptPath: string,
    checkSetup: boolean,
  ): Promise<void> {
    const commands = await this.commandsOf(project, checkSetup)
    await this.inKeptBase(keptPath, project.base_branch, 'repo_path', async (dir) => {
      for (const { command, reason, ...named } of commands) {
        const answer = await this.inspector.commandExists(command, dir)
        if (answer === 'no_shell')
          throw new ValidationError('The commands could not be checked: no shell was found', {
            field: 'repo_path',
            reason: 'no_shell',
          })
        if (answer === 'no')
          throw new ValidationError(`${command} does not resolve in that repository`, {
            field: 'repo_path',
            reason,
            ...named,
          })
      }
    })
  }

  private async commandsOf(project: ProjectView, checkSetup: boolean) {
    return [
      ...(checkSetup && project.setup_command !== null
        ? [{ command: project.setup_command, reason: 'setup_command' }]
        : []),
      ...(await this.repository.testCommands(project.id)).map((c) => ({
        command: c.command,
        reason: 'test_command',
        name: c.name,
      })),
    ]
  }

  /**
   * A new path for an existing project, refused on `repo_path`: not a git repository
   * (`not_git`), no remote pointing at the project's `github_repo` (`remote_mismatch`), its setup
   * command or a test command not resolving there (`setup_command`, `test_command` with the
   * command's name), or no shell to check them with (`no_shell`). The setup command is checked
   * here only when the same request does not replace it.
   */
  private async checkNewPath(
    project: ProjectView,
    repoPath: string,
    checkSetup: boolean,
  ): Promise<void> {
    const refuse = (message: string, details: Record<string, unknown>): never => {
      throw new ValidationError(message, { field: 'repo_path', ...details })
    }
    const repo = await this.inspector.inspect(repoPath)
    if (!repo.isGitRepo) refuse('repo_path is not a git repository', { reason: 'not_git' })
    if (!matchesGithubRepo(repo.remotes, project.github_repo))
      refuse('No remote of that repository points at the project’s github_repo', {
        reason: 'remote_mismatch',
        remotes: repo.remotes,
      })
    const commands = await this.commandsOf(project, checkSetup)
    for (const { command, reason, ...named } of commands) {
      const answer = await this.inspector.commandExists(command, repoPath)
      if (answer === 'no_shell')
        refuse('The commands could not be checked: no shell was found', { reason: 'no_shell' })
      if (answer === 'no')
        refuse(`${command} does not resolve in that repository`, { reason, ...named })
    }
  }

  /** A unique violation on the path is a lost race: the same refusal as a path already taken. */
  private async lostPathRace(error: unknown, repoPath: string): Promise<unknown> {
    if (!isTakenPath(error)) return error
    const key = await this.repository.holderOf(repoPath)
    return new ValidationError('Another project took that repository meanwhile', {
      field: 'repo_path',
      reason: 'taken',
      ...(key === undefined ? {} : { key }),
    })
  }

  async testCommands(key: string): Promise<TestCommandView[]> {
    return this.repository.testCommands((await this.project(key)).id)
  }

  async addTestCommand(
    key: string,
    body: { name: string; command: string },
  ): Promise<TestCommandView> {
    const project = await this.project(key)
    const name = await this.checkName(project.id, body.name)
    await this.checkCommand(project, body.command)
    try {
      return await this.repository.addTestCommand(project, name, body.command)
    } catch (error) {
      throw this.nameRace(error)
    }
  }

  /** All or none: every field present is checked before any is written. */
  async updateTestCommand(
    key: string,
    id: string,
    body: {
      name?: string | undefined
      command?: string | undefined
      is_default?: true | undefined
    },
  ): Promise<TestCommandView> {
    const project = await this.project(key)
    if ((await this.repository.testCommand(project.id, id)) === undefined) {
      throw new NotFoundError('No such test command')
    }
    const changes: { name?: string; command?: string; is_default?: true } = {}
    if (body.name !== undefined) changes.name = await this.checkName(project.id, body.name, id)
    if (body.command !== undefined) {
      await this.checkCommand(project, body.command)
      changes.command = body.command
    }
    if (body.is_default === true) changes.is_default = true
    try {
      const updated = await this.repository.updateTestCommand(project, id, changes)
      if (updated === undefined) throw new NotFoundError('No such test command')
      return updated
    } catch (error) {
      throw this.nameRace(error)
    }
  }

  async removeTestCommand(key: string, id: string): Promise<void> {
    const project = await this.project(key)
    const outcome = await this.repository.deleteTestCommand(project, id)
    if (outcome === 'missing') throw new NotFoundError('No such test command')
    if (outcome === 'default') {
      throw new ConflictError(
        'The default test command cannot be removed; make another the default',
      )
    }
  }

  private async project(key: string): Promise<ProjectView> {
    const project = await this.repository.byKey(key)
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    return project
  }

  private async checkName(projectId: string, raw: string, exceptId?: string): Promise<string> {
    const name = raw.trim()
    if (name === '' || name.length > 40) {
      throw new ValidationError('The name must be 1 to 40 characters', { field: 'name' })
    }
    if (await this.repository.nameTaken(projectId, name, exceptId)) {
      throw new ValidationError('Another test command of this project has that name', {
        field: 'name',
      })
    }
    return name
  }

  private async checkCommand(project: ProjectView, command: string): Promise<void> {
    if (command.trim() === '' || command.length > 500) {
      throw new ValidationError('The command must be 1 to 500 characters, not blank', {
        field: 'command',
      })
    }
    if (!project.repo_kept) {
      await this.resolves(command, project.repo_path, 'command', 'The test command')
      return
    }
    // A kept clone whose folder is gone is made again first.
    const path = await this.ensureKept(project.key, project.github_repo)
    await this.inKeptBase(path, project.base_branch, 'command', (dir) =>
      this.resolves(command, dir, 'command', 'The test command'),
    )
  }

  /**
   * Refuses a command whose first word does not resolve in `repoPath`, on `field`; and, on that
   * field with reason `no_shell`, one the server could not check for want of a shell.
   */
  private async resolves(
    command: string,
    repoPath: string,
    field: string,
    what: string,
  ): Promise<void> {
    const answer = await this.inspector.commandExists(command, repoPath)
    if (answer === 'no_shell')
      throw new ValidationError(`${what} could not be checked: no shell was found`, {
        field,
        reason: 'no_shell',
      })
    if (answer === 'no')
      throw new ValidationError(`${what} does not resolve in that repository`, { field })
  }

  /** Two requests can pass the name check together; the index decides, and it is a 400. */
  private nameRace(error: unknown): unknown {
    return isTakenName(error)
      ? new ValidationError('Another test command of this project has that name', {
          field: 'name',
        })
      : error
  }

  private async checkSetupCommand(command: string, project: ProjectView): Promise<void> {
    if (!project.repo_kept) {
      await this.resolves(command, project.repo_path, 'setup_command', 'The setup command')
      return
    }
    const path = await this.ensureKept(project.key, project.github_repo)
    await this.inKeptBase(path, project.base_branch, 'setup_command', (dir) =>
      this.resolves(command, dir, 'setup_command', 'The setup command'),
    )
  }
}

function blankToNull(value: string | null | undefined): string | null {
  return value === undefined || value === null || value.trim() === '' ? null : value
}

function omitPath<T extends { repo_path?: string | undefined }>(body: T): Omit<T, 'repo_path'> {
  const { repo_path: _, ...rest } = body
  return rest
}

/** The refusal for a failure of the board's own git work, on `field` (`base_missing`: the base). */
function refusal(failure: KeeperFailure, field: string): ValidationError {
  switch (failure.reason) {
    case 'folder_in_use':
      return new ValidationError('The board’s folder for this project is used by something else', {
        field: 'key',
        reason: 'folder_in_use',
      })
    case 'clone_failed':
      return new ValidationError('The board could not clone that repository', {
        field: 'github_repo',
        reason: 'clone_failed',
        output: failure.output,
      })
    case 'base_missing':
      return new ValidationError('origin has no branch of that name', {
        field: 'base_branch',
        reason: 'base_missing',
        output: failure.output,
      })
    case 'fetch_failed':
      return new ValidationError('The board could not fetch the base branch', {
        field,
        reason: 'fetch_failed',
        output: failure.output,
      })
  }
}

const MAX_NAMES = 50

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Names no container is given from the runner's environment, compared ignoring case: the board's
 * and Claude's keys, any GitHub token, and what would break the container if the value of the
 * runner's machine replaced the image's.
 */
const REFUSED = [
  /^(RUNNER_KEY|SECRETS_KEY|DATABASE_URL|PORT|CLAUDE_CODE_OAUTH_TOKEN)$/i,
  /^(BOARD_|ANTHROPIC_)/i,
  /^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i,
  /^(PATH|HOME|CLAUDE_CONFIG_DIR|NODE_OPTIONS)$/i,
  /^(GIT_CONFIG_|DOCKER_)/i,
]

/** The names to store, each once; a refusal names the name. */
function checkContainerEnv(names: readonly string[]): string[] {
  const refuse = (message: string, name: string): never => {
    throw new ValidationError(message, { field: 'container_env', name })
  }
  const unique = [...new Set(names)]
  const over = unique[MAX_NAMES]
  if (over !== undefined) refuse(`At most ${MAX_NAMES} names; ${over} is one too many`, over)
  for (const name of unique) {
    if (!NAME.test(name)) refuse(`${name} is not a variable name`, name)
    if (REFUSED.some((rule) => rule.test(name)))
      refuse(`${name} is never given to a container`, name)
  }
  return unique
}
