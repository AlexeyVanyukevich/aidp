import { execFileSync, spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { createKeepAwake } from '../../src/keep-awake.js'

const mac = process.platform === 'darwin'

async function until<T>(read: () => T | null | false, ms: number): Promise<T | null> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > end) return null
    await new Promise((done) => setTimeout(done, 50))
  }
}

/** The pids of every caffeinate process whose command line watches `pid`. */
function caffeinatesWatching(pid: number): number[] {
  let out = ''
  try {
    out = execFileSync('pgrep', ['-f', `caffeinate -i -w ${pid}`], { encoding: 'utf8' })
  } catch {
    return []
  }
  return out
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(Number)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(!mac)('the real idle-sleep hold (macOS)', () => {
  const real = (pid: number, log: string[]) =>
    createKeepAwake({
      platform: process.platform,
      spawn: (command, args, options) => spawn(command, [...args], options),
      pid,
      log: (line) => void log.push(line),
    })

  it('asserts PreventUserIdleSystemSleep and ends with the watched pid (AC6)', async () => {
    const watched = spawn('sleep', ['30'], { stdio: 'ignore' })
    const pid = watched.pid as number
    const log: string[] = []
    const release = real(pid, log).take()
    try {
      const caffeinate = await until(() => caffeinatesWatching(pid)[0], 5000)
      expect(caffeinate).not.toBeNull()
      const listed = await until(() => {
        const text = execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' })
        return text
          .split('\n')
          .some(
            (line) =>
              line.includes(`pid ${caffeinate}(caffeinate)`) &&
              line.includes('PreventUserIdleSystemSleep'),
          )
      }, 5000)
      expect(listed).toBe(true)
      watched.kill('SIGKILL')
      expect(await until(() => !alive(caffeinate as number), 5000)).toBe(true)
      expect(log).toEqual([])
    } finally {
      watched.kill('SIGKILL')
      release()
    }
  })

  it('ends its caffeinate on release (AC7)', async () => {
    const log: string[] = []
    const release = real(process.pid, log).take()
    const caffeinate = await until(() => caffeinatesWatching(process.pid)[0], 5000)
    expect(caffeinate).not.toBeNull()
    release()
    expect(await until(() => !alive(caffeinate as number), 5000)).toBe(true)
  })
})
