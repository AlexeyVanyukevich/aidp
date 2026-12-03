import { spawn as nodeSpawn } from 'node:child_process'

export interface KeepAwakeChild {
  kill(): boolean
  unref(): void
  on(event: 'error', listener: (error: Error) => void): unknown
}

export type KeepAwakeSpawn = (
  command: string,
  args: readonly string[],
  options: { stdio: 'ignore' },
) => KeepAwakeChild

export interface KeepAwake {
  /** Takes the hold; the function it returns releases it, once. */
  take(): () => void
}

export interface KeepAwakeDeps {
  platform: string
  spawn: KeepAwakeSpawn
  /** The pid `caffeinate` watches: when it ends, the assertion ends with it. */
  pid: number
  log: (line: string) => void
}

/**
 * An idle-sleep assertion, held by `caffeinate -i -w <pid>` on macOS and nothing elsewhere. The
 * child is not detached, so it stays in the runner's process group, and it is unref'd, so it
 * never keeps the event loop alive. A failure is logged once and changes nothing else.
 */
export function createKeepAwake(deps: KeepAwakeDeps): KeepAwake {
  const noop = () => {}
  return {
    take() {
      if (deps.platform !== 'darwin') return noop
      let logged = false
      const fail = (error: unknown) => {
        if (logged) return
        logged = true
        const reason = error instanceof Error ? error.message : String(error)
        deps.log(`board-cli: could not hold the idle-sleep assertion: ${reason}`)
      }
      let child: KeepAwakeChild
      try {
        child = deps.spawn('caffeinate', ['-i', '-w', String(deps.pid)], { stdio: 'ignore' })
        child.on('error', fail)
        child.unref()
      } catch (error) {
        fail(error)
        return noop
      }
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          child.kill()
        } catch {
          // The child is already gone.
        }
      }
    },
  }
}

/** The hold the runner uses: this process's platform and pid, node's spawn, the runner log. */
export function realKeepAwake(): KeepAwake {
  return createKeepAwake({
    platform: process.platform,
    spawn: (command, args, options) => nodeSpawn(command, [...args], options),
    pid: process.pid,
    log: (line) => console.error(line),
  })
}
