import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { ValidationError } from '../../shared/errors.js'
import {
  isMemberOfKey,
  projectKeyExists,
  readBoardSettings,
  writeBoardSettings,
  type BoardSettingsChange,
} from './settings.repository.js'

export interface SettingsView {
  resume_at_reset: boolean
  context_ceiling_tokens: number
  claude_allow_untested: boolean
  /** On a hosted board, null for a user outside the project, whatever is chosen. */
  board_project_key: string | null
  /** Whether a project is chosen. */
  board_project_set: boolean
}

export class SettingsService {
  constructor(private readonly db: Kysely<Database>) {}

  /** `userId` is given on a hosted board: the key is shown to the project's members only. */
  async get(userId?: string): Promise<SettingsView> {
    const stored = await readBoardSettings(this.db)
    const key = stored.board_project_key
    const shown =
      key === null || userId === undefined || (await isMemberOfKey(this.db, userId, key))
    return {
      resume_at_reset: stored.resume_at_reset,
      context_ceiling_tokens: stored.context_ceiling_tokens,
      claude_allow_untested: stored.claude_allow_untested,
      board_project_key: shown ? key : null,
      board_project_set: key !== null,
    }
  }

  async update(changes: BoardSettingsChange): Promise<SettingsView> {
    const key = changes.board_project_key
    if (key !== undefined && key !== null && !(await projectKeyExists(this.db, key)))
      throw new ValidationError(`No project ${key}`, { field: 'board_project_key' })
    await writeBoardSettings(this.db, changes)
    return this.get()
  }
}
