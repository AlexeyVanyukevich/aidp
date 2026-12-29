import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { projectKeyExists, writeBoardSettings } from './settings.repository.js'

/** The names `./run settings:set` takes. */
export const SETTING_NAMES = ['resume-at-reset', 'context-ceiling-tokens', 'board-project'] as const

/** A refusal of a name or value, in one line. */
export class SettingRefused extends Error {}

/** Sets one board-wide value on the database; answers the line saying what was stored. */
export async function setBoardSetting(
  db: Kysely<Database>,
  name: string | undefined,
  value: string | undefined,
): Promise<string> {
  if (value === undefined || name === undefined)
    throw new SettingRefused(
      `usage: settings:set <name> <value>; names: ${SETTING_NAMES.join(', ')}`,
    )
  switch (name) {
    case 'resume-at-reset': {
      if (value !== 'true' && value !== 'false')
        throw new SettingRefused('resume-at-reset takes true or false')
      await writeBoardSettings(db, { resume_at_reset: value === 'true' })
      return `resume-at-reset is now ${value}`
    }
    case 'context-ceiling-tokens': {
      const tokens = Number(value)
      if (
        !/^[0-9]+$/.test(value) ||
        !Number.isSafeInteger(tokens) ||
        tokens < 1 ||
        tokens > 2147483647
      )
        throw new SettingRefused('context-ceiling-tokens takes a whole number above 0')
      await writeBoardSettings(db, { context_ceiling_tokens: tokens })
      return `context-ceiling-tokens is now ${tokens}`
    }
    case 'board-project': {
      if (value === 'none') {
        await writeBoardSettings(db, { board_project_key: null })
        return 'board-project is now none'
      }
      if (!(await projectKeyExists(db, value)))
        throw new SettingRefused(`board-project: no project ${value}`)
      await writeBoardSettings(db, { board_project_key: value })
      return `board-project is now ${value}`
    }
    default:
      throw new SettingRefused(`Unknown setting ${name}; names: ${SETTING_NAMES.join(', ')}`)
  }
}
