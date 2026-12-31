import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { endTree, nodeHost } from '@board/platform'
import { onTestFinished } from 'vitest'

type EndTree = (
  pid: number,
  options: { platform: NodeJS.Platform; host: typeof nodeHost; graceMs: number },
) => Promise<void>

export interface EndOptions {
  /** Whether the child's own exit has been seen; only Windows reads it. */
  exited?: () => boolean
  /** For tests: the platform to act as. */
  platform?: NodeJS.Platform
  /** For tests: the end of a process tree on Windows. */
  endTree?: EndTree
}

/**
 * Ends the process with this pid and all it started, with no grace: SIGKILL to its group off
 * Windows, whatever the child's exit state, its tree on Windows unless it has exited (its pid may
 * be reused). One already gone is not an error.
 */
export async function endSpawned(pid: number, options: EndOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    if (options.exited?.() === true) return
    await (options.endTree ?? endTree)(pid, { platform, host: nodeHost, graceMs: 0 })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/** Whether the child's own exit has been seen. */
export const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null

/**
 * Registers the end of a spawned child with the running test. Call it inside a test body.
 */
export function endWhenTestFinishes(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  onTestFinished(() => endSpawned(pid, { exited: () => hasExited(child) }))
}

/**
 * Spawns detached off Windows, so the child and what it starts are one group, and ends it when
 * the running test finishes. Call it inside a test body.
 */
export function spawnEnding(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' })
  endWhenTestFinishes(child)
  return child
}
