import type { Kysely, Transaction } from 'kysely'
import type { Database, ProjectCommands, StartOutcome } from '../../db/schema.js'
import { publish } from '../../shared/bus.js'
import type { Gh } from '../runs/pr-poller.js'
import { parseProjectCommands } from '../specs/project-commands.js'
import { settingsOf } from './start.service.js'

/** What a read of the pull request of a Start task found, when the owner marks it done. */
export type PullRequestReading = 'merged' | Exclude<StartOutcome, 'written' | 'settings_changed'>

/** The newest delivery run of the task: the one whose pull request and spec version count. */
const latestDeliveryRun = (db: Kysely<Database> | Transaction<Database>, taskId: string) =>
  db
    .selectFrom('runs')
    .select(['pr_number', 'spec_version'])
    .where('task_id', '=', taskId)
    .where('kind', '=', 'delivery')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()

/**
 * Reads the pull request once, outside any transaction. Never throws for `gh`: a read that
 * fails, or no `gh` at all, is `unreadable`.
 */
export async function readPullRequest(
  db: Kysely<Database>,
  gh: Gh,
  taskId: string,
): Promise<PullRequestReading> {
  const run = await latestDeliveryRun(db, taskId)
  if (run === undefined || run.pr_number === null) return 'no_pr'
  const { github_repo } = await db
    .selectFrom('tasks')
    .innerJoin('projects', 'projects.id', 'tasks.project_id')
    .select('projects.github_repo')
    .where('tasks.id', '=', taskId)
    .executeTakeFirstOrThrow()
  try {
    const result = await gh([
      'pr',
      'view',
      String(run.pr_number),
      '--repo',
      github_repo,
      '--json',
      'state',
    ])
    if (result.code !== 0) return 'unreadable'
    const { state } = JSON.parse(result.stdout) as { state: string }
    return state === 'MERGED' ? 'merged' : 'not_merged'
  } catch {
    return 'unreadable'
  }
}

/**
 * What became of a Start task's commands, decided once, in the transaction that has just moved
 * it from Review to Done and so holds its row. Merged, the approved spec's commands are written
 * to the project, unless its settings have changed since the task was started. For any other
 * task this does nothing.
 */
export async function settleStartResult(
  trx: Transaction<Database>,
  taskId: string,
  reading: PullRequestReading,
): Promise<void> {
  const task = await trx
    .selectFrom('tasks')
    .select(['start', 'start_result', 'start_settings', 'project_id'])
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow()
  if (!task.start || task.start_result !== null) return
  const run = await latestDeliveryRun(trx, taskId)
  if (run === undefined || run.spec_version === null) return
  const spec = await trx
    .selectFrom('specs')
    .select('body_md')
    .where('task_id', '=', taskId)
    .where('version', '=', run.spec_version)
    .executeTakeFirstOrThrow()
  const { commands } = parseProjectCommands(spec.body_md)
  if (commands === null) return
  const outcome =
    reading === 'merged'
      ? await writeCommands(trx, task.project_id, task.start_settings, commands)
      : reading
  await trx
    .updateTable('tasks')
    .set({ start_result: JSON.stringify({ outcome, ...commands }) })
    .where('id', '=', taskId)
    .execute()
  await publish(trx, { topic: 'task.updated', taskId })
}

/** The same setup command and the same commands, whatever order they are listed in. */
function sameSettings(a: ProjectCommands, b: ProjectCommands): boolean {
  const lines = ({ tests }: ProjectCommands) =>
    tests.map((test) => JSON.stringify([test.name, test.command, test.default])).sort()
  return a.setup === b.setup && JSON.stringify(lines(a)) === JSON.stringify(lines(b))
}

/**
 * Writes the spec's commands over the settings the task started from. The project's row is
 * locked, then its test commands' rows: after the task's, as every path that queues a run does.
 * No entry is removed.
 */
async function writeCommands(
  trx: Transaction<Database>,
  projectId: string,
  started: ProjectCommands | null,
  commands: ProjectCommands,
): Promise<'written' | 'settings_changed'> {
  const project = await trx
    .selectFrom('projects')
    .select(['key', 'setup_command'])
    .where('id', '=', projectId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
  const rows = await trx
    .selectFrom('project_test_commands')
    .select(['id', 'name', 'is_default'])
    .where('project_id', '=', projectId)
    .forUpdate()
    .execute()
  const now = await settingsOf(trx, projectId, project.setup_command)
  if (started === null || !sameSettings(started, now)) return 'settings_changed'

  await trx
    .updateTable('projects')
    .set({ setup_command: commands.setup })
    .where('id', '=', projectId)
    .execute()

  const named = (name: string) => rows.find((row) => row.name.toLowerCase() === name.toLowerCase())
  const set = (id: string, fields: { name?: string; command: string; is_default?: boolean }) =>
    trx.updateTable('project_test_commands').set(fields).where('id', '=', id).execute()
  const chosen = commands.tests.find((test) => test.default)!
  const current = rows.find((row) => row.is_default)
  const holder = named(chosen.name)
  if (holder !== undefined && holder !== current) {
    if (current !== undefined)
      await trx
        .updateTable('project_test_commands')
        .set({ is_default: false })
        .where('id', '=', current.id)
        .execute()
    await set(holder.id, { command: chosen.command, is_default: true })
  } else if (current !== undefined) {
    await set(current.id, { name: chosen.name, command: chosen.command })
    current.name = chosen.name
  }
  for (const test of commands.tests) {
    if (test === chosen) continue
    const entry = named(test.name)
    if (entry !== undefined) await set(entry.id, { command: test.command })
    else
      await trx
        .insertInto('project_test_commands')
        .values({ project_id: projectId, name: test.name, command: test.command })
        .execute()
  }
  await publish(trx, { topic: 'project.updated', key: project.key })
  return 'written'
}
