import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'

export interface BoardSettings {
  resume_at_reset: boolean
  context_ceiling_tokens: number
  claude_allow_untested: boolean
  /** The stored key; it may name no project. */
  board_project_key: string | null
}

export type BoardSettingsChange = Partial<BoardSettings>

const COLUMNS = [
  'resume_at_reset',
  'context_ceiling_tokens',
  'claude_allow_untested',
  'board_project_key',
] as const

export async function readBoardSettings(db: Kysely<Database>): Promise<BoardSettings> {
  return db.selectFrom('board_settings').select(COLUMNS).executeTakeFirstOrThrow()
}

export async function writeBoardSettings(
  db: Kysely<Database>,
  changes: BoardSettingsChange,
): Promise<BoardSettings> {
  await db.updateTable('board_settings').set(changes).execute()
  return readBoardSettings(db)
}

export async function projectKeyExists(db: Kysely<Database>, key: string): Promise<boolean> {
  const row = await db.selectFrom('projects').select('id').where('key', '=', key).executeTakeFirst()
  return row !== undefined
}

/** Whether a user belongs to the project with this key. */
export async function isMemberOfKey(
  db: Kysely<Database>,
  userId: string,
  key: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('projects')
    .innerJoin('project_members', 'project_members.project_id', 'projects.id')
    .select('projects.id')
    .where('projects.key', '=', key)
    .where('project_members.user_id', '=', userId)
    .executeTakeFirst()
  return row !== undefined
}
