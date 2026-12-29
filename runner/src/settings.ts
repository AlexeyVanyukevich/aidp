import type { WorkSettings } from './config.js'

/** What a piece of work uses before the board has answered once. */
export const DEFAULT_SETTINGS: WorkSettings = {
  contextCeilingTokens: 150_000,
  boardProjectKey: 'AIDP',
  allowUntested: false,
}

/** A project's command timeout when its claim carries none: an older board's. */
export const DEFAULT_TEST_TIMEOUT_SECONDS = 1800

/** The milliseconds a project's setup and test commands may each run. */
export function commandTimeoutMs(project: { test_timeout_seconds?: number }): number {
  return (project.test_timeout_seconds ?? DEFAULT_TEST_TIMEOUT_SECONDS) * 1000
}

/** The board's answer to `GET /api/runner/settings`. */
export interface BoardSettingsAnswer {
  context_ceiling_tokens: number
  board_project_key: string | null
  allow_untested: boolean
  /** Whether the board has Claude accounts: true on a local board, false on a hosted one. */
  claude_accounts?: boolean
}

/**
 * Reads the board's settings before each piece of work. A read that fails does not stop the work:
 * it uses the last values read, or the defaults before any, and says so in one line.
 */
export class SettingsReader {
  private last: WorkSettings = DEFAULT_SETTINGS
  /** The last answer to whether the board has Claude accounts; none before the board answers. */
  claudeAccounts: boolean | undefined = undefined

  constructor(
    private readonly api: { settings(): Promise<BoardSettingsAnswer> },
    private readonly log: (line: string) => void = (line) => console.error(line),
  ) {}

  async read(): Promise<WorkSettings> {
    try {
      const answer = await this.api.settings()
      this.last = {
        contextCeilingTokens: answer.context_ceiling_tokens,
        // A runner told no project has none of the board's own: every project is a managed one.
        boardProjectKey: answer.board_project_key ?? '',
        allowUntested: answer.allow_untested,
      }
      if (typeof answer.claude_accounts === 'boolean') this.claudeAccounts = answer.claude_accounts
    } catch (error) {
      this.log(
        `board-cli: the board's settings could not be read (${error instanceof Error ? error.message : String(error)}); using the last values`,
      )
    }
    return this.last
  }
}
