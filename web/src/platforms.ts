import type { Platform, TaskView } from './types'

/** The platforms a task can be specific to, in the order they are shown. */
export const PLATFORMS: readonly Platform[] = ['windows', 'macos', 'ubuntu']

export const PLATFORM_NAMES: Record<Platform, string> = {
  windows: 'Windows',
  macos: 'macOS',
  ubuntu: 'Ubuntu',
}

type Host = NonNullable<TaskView['host_os']>

const HOST_NAMES: Record<Host, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }

/** An Ubuntu task runs on what Node calls Linux, WSL included. */
const HOST_OF: Record<Platform, Host> = { windows: 'windows', macos: 'macos', ubuntu: 'linux' }

/** "Windows", "Windows and macOS" or "Windows, macOS and Ubuntu". */
export function joinNames(platforms: readonly Platform[]): string {
  const names = platforms.map((platform) => PLATFORM_NAMES[platform])
  const last = names.pop() ?? ''
  return names.length === 0 ? last : `${names.join(', ')} and ${last}`
}

/** The platforms that set a task apart: none for a task marked with all of them. */
export function distinguishing(platforms: readonly Platform[]): readonly Platform[] {
  return platforms.length === PLATFORMS.length ? [] : platforms
}

/** What the open card says when the board's machine is not one of the task's platforms. */
export function warningLine(
  platforms: readonly Platform[],
  host: TaskView['host_os'],
): string | null {
  const specific = distinguishing(platforms)
  if (host === null || specific.length === 0) return null
  if (specific.some((platform) => HOST_OF[platform] === host)) return null
  return `This task is specific to ${joinNames(specific)}; this board runs on ${HOST_NAMES[host]}.`
}
