import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigurationError, isLoopbackHost } from '@board/platform'

/** What a home holds once a runner has worked in it. */
const WORK_FOLDERS = ['runs', 'worktrees', 'repos']

function recorded(file: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { board?: unknown }
    return typeof parsed.board === 'string' ? parsed.board : 'an unreadable record'
  } catch {
    return 'an unreadable record'
  }
}

/**
 * Records in `<home>/board.json` which board the home serves, one value for every loopback
 * address and else the URL's origin, and refuses a home that serves another: its runs, worktrees
 * and clones belong to that board. An unrecorded home that already holds work was a local board's,
 * so a board elsewhere does not take it over.
 */
export function claimHome(home: string, boardUrl: string): void {
  const { hostname, origin } = new URL(boardUrl)
  const loopback = isLoopbackHost(hostname)
  const board = loopback ? 'loopback' : origin
  const file = join(home, 'board.json')
  if (existsSync(file)) {
    const other = recorded(file)
    if (other === board) return
    throw new ConfigurationError(
      `Invalid configuration: ${file} says this home serves ${other}, not ${board}; set BOARD_HOME to another folder`,
    )
  }
  if (!loopback && WORK_FOLDERS.some((folder) => existsSync(join(home, folder))))
    throw new ConfigurationError(
      `Invalid configuration: ${home} holds runs, worktrees or repos of another board; set BOARD_HOME to another folder`,
    )
  mkdirSync(home, { recursive: true })
  writeFileSync(file, `${JSON.stringify({ board })}\n`)
}
