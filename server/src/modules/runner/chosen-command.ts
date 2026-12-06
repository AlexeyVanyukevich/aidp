import type { Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'

/** The text of the task's chosen test command, else of its project's default. */
export async function chosenCommand(trx: Transaction<Database>, taskId: string): Promise<string> {
  const row = await trx
    .selectFrom('tasks')
    .select((eb) => [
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
  return row.chosen ?? row.fallback ?? 'npm test'
}
