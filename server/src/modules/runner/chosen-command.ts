import type { Transaction } from 'kysely'
import type { Database, ProjectCommands } from '../../db/schema.js'
import { parseProjectCommands } from '../specs/project-commands.js'

/** A Start task's commands: the test command is the default one, and Setup may be none. */
export const startCommands = (
  commands: ProjectCommands,
): { test_command: string; setup_command: string | null } => ({
  test_command: commands.tests.find((test) => test.default)!.command,
  setup_command: commands.setup,
})

/**
 * The text of the task's chosen test command, else of its project's default. A Start task has
 * neither: its command is the default of its approved spec's `## Project commands`.
 */
export async function chosenCommand(trx: Transaction<Database>, taskId: string): Promise<string> {
  const row = await trx
    .selectFrom('tasks')
    .select((eb) => [
      'tasks.start',
      eb
        .selectFrom('specs as s')
        .select('s.body_md')
        .whereRef('s.task_id', '=', 'tasks.id')
        .where('s.status', '=', 'approved')
        .orderBy('s.version', 'desc')
        .limit(1)
        .as('approved'),
      eb
        .selectFrom('project_test_commands as c')
        .select('c.command')
        .whereRef('c.id', '=', 'tasks.test_command_id')
        .as('chosen'),
      eb
        .selectFrom('project_test_commands as d')
        .select('d.command')
        .whereRef('d.project_id', '=', 'tasks.project_id')
        .where('d.is_default', '=', true)
        .as('fallback'),
    ])
    .where('tasks.id', '=', taskId)
    .executeTakeFirstOrThrow()
  if (row.start && row.approved !== null) {
    const { commands } = parseProjectCommands(row.approved)
    if (commands !== null) return startCommands(commands).test_command
  }
  return row.chosen ?? row.fallback ?? 'npm test'
}
