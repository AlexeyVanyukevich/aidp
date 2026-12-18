import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors.js'
import {
  isTakenName,
  isTakenPath,
  type MemberView,
  type ProjectRepository,
  type ProjectView,
  type ProjectWithLinks,
  type TestCommandView,
} from './project.repository.js'
import type { BatchSuggest } from '../../shared/vocabulary.js'
import { matchesGithubRepo, type RepoInspector } from './repo-inspector.js'
import {
  normalizeRepoPath,
  realPathRules,
  samePath,
  storedForm,
  type PathRules,
} from './repo-path.js'

export class ProjectService {
  constructor(
    private readonly repository: ProjectRepository,
    private readonly inspector: RepoInspector,
    private readonly paths: PathRules = realPathRules,
  ) {}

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

  async removeMember(key: string, actorId: string, userId: string): Promise<void> {
    const project = await this.ownedBy(key, actorId)
    const role = await this.repository.memberRole(project.id, userId)
    if (role === 'owner') {
      throw new ValidationError('The owner of a project cannot be removed', { field: 'userId' })
    }
    if (!(await this.repository.removeMember(project.id, userId))) {
      throw new NotFoundError('No such member')
    }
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
    body: Omit<ProjectView, 'id' | 'setup_command' | 'batch_suggest'> & {
      setup_command?: string | null
    },
    ownerId: string,
  ): Promise<ProjectView> {
    const setupCommand = blankToNull(body.setup_command)
    if (await this.repository.keyTaken(body.key)) {
      throw new ValidationError('A project already uses this key', { field: 'key' })
    }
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
    if (setupCommand !== null) await this.checkSetupCommand(setupCommand, repoPath)
    // `npm test` is not checked: the repository may not have been set up yet.
    try {
      return await this.repository.insert(
        { ...body, repo_path: repoPath, setup_command: setupCommand },
        'npm test',
        ownerId,
      )
    } catch (error) {
      throw await this.lostPathRace(error, repoPath)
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
      repo_path?: string | undefined
    },
  ): Promise<ProjectView> {
    const raw = body.repo_path
    if (raw === undefined) {
      const project = await this.repository.byKey(key)
      if (project === undefined) throw new NotFoundError(`No project ${key}`)
      const updated = await this.repository.update(
        key,
        await this.otherChanges(body, project.repo_path),
      )
      if (updated === undefined) throw new NotFoundError(`No project ${key}`)
      return updated
    }
    const result = await this.repository.locked(key, async (trx, project) => {
      const repoPath = await this.usablePath(raw, key)
      const same = samePath(
        storedForm(project.repo_path, this.paths),
        repoPath,
        this.paths.platform,
      )
      const changes: Parameters<ProjectRepository['update']>[1] = {}
      if (!same) {
        const task = await this.repository.inFlight(trx, project)
        if (task !== undefined)
          throw new ConflictError(`${task} has a run in flight`, {
            reason: 'run_in_flight',
            task,
          })
        await this.checkNewPath(project, repoPath, body.setup_command === undefined)
        changes.repo_path = repoPath
      }
      Object.assign(changes, await this.otherChanges(body, repoPath))
      if (Object.keys(changes).length === 0) return project
      try {
        return await this.repository.update(key, changes, trx)
      } catch (error) {
        throw await this.lostPathRace(error, repoPath)
      }
    })
    if (result === undefined) throw new NotFoundError(`No project ${key}`)
    return result
  }

  /** The setup command and batch-suggest changes of a PATCH, the command checked at `repoPath`. */
  private async otherChanges(
    body: { setup_command?: string | null | undefined; batch_suggest?: BatchSuggest | undefined },
    repoPath: string,
  ): Promise<{ setup_command?: string | null; batch_suggest?: BatchSuggest }> {
    const changes: { setup_command?: string | null; batch_suggest?: BatchSuggest } = {}
    if (body.setup_command !== undefined) {
      const setupCommand = blankToNull(body.setup_command)
      if (setupCommand !== null) await this.checkSetupCommand(setupCommand, repoPath)
      changes.setup_command = setupCommand
    }
    if (body.batch_suggest !== undefined) changes.batch_suggest = body.batch_suggest
    return changes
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
    const commands = [
      ...(checkSetup && project.setup_command !== null
        ? [{ command: project.setup_command, reason: 'setup_command' }]
        : []),
      ...(await this.repository.testCommands(project.id)).map((c) => ({
        command: c.command,
        reason: 'test_command',
        name: c.name,
      })),
    ]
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
    await this.resolves(command, project.repo_path, 'command', 'The test command')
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

  private async checkSetupCommand(command: string, repoPath: string): Promise<void> {
    await this.resolves(command, repoPath, 'setup_command', 'The setup command')
  }
}

function blankToNull(value: string | null | undefined): string | null {
  return value === undefined || value === null || value.trim() === '' ? null : value
}
