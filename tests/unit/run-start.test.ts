import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { background, foreground, type Machine, OUTPUT_LOST, type Part } from '../../scripts/run.js'
import { Died, launcher, World, type WorldOptions } from './run-world.js'

const PIDS: Record<Part, number> = { runner: 101, server: 102, web: 103 }
const HEALTH = 'http://127.0.0.1:4100/api/health'
const WEB = 'http://127.0.0.1:5174/'

interface Board {
  /** A part whose root dies as it starts. */
  dies?: Part
  /** What each part writes to its log as it starts. */
  logs?: Partial<Record<Part, string>>
  /** What a GET answers, by URL, from when on (ms since the start). */
  answers?: Partial<Record<string, { status: number | null; from?: number }>>
  /** When the runner's log first says it is claiming, in ms; never when absent. */
  claimingAt?: number
}

/** A world where `spawnPart` starts the parts as the launcher would, by the board's script. */
function boardWorld(o: WorldOptions & Board) {
  let claimed = false
  const world = new World({
    ...o,
    tick: (self, elapsed) => {
      if (!claimed && o.claimingAt !== undefined && elapsed >= o.claimingAt) {
        claimed = true
        appendFileSync(
          join(self.runDir, 'runner.log'),
          'board-cli: claiming from http://127.0.0.1:4100\n',
        )
      }
      o.tick?.(self, elapsed)
    },
  })
  const m: Machine = world.machine({
    spawnPart: (part, logFile) => {
      const pid = PIDS[part]
      if (o.logs?.[part] !== undefined) appendFileSync(logFile, o.logs[part])
      if (o.dies === part) return pid
      world.procs.set(pid, {
        pid,
        command: o.platform === 'win32' ? 'node.exe' : launcher(part),
        startedAt: world.now(),
      })
      world.groups.add(pid)
      return pid
    },
    get: async (url) => {
      const answer = o.answers?.[url]
      if (answer === undefined) return null
      return world.elapsed >= (answer.from ?? 0) ? answer.status : null
    },
  })
  return { w: world, m }
}

const UP: Required<Pick<Board, 'answers' | 'claimingAt'>> = {
  answers: { [HEALTH]: { status: 200 }, [WEB]: { status: 200 } },
  claimingAt: 1_000,
}

/** Everything started was ended, runner first, and no pid file is left. */
function expectAllStopped(w: World, started: Part[]) {
  expect(readdirSync(w.runDir).filter((f) => f.endsWith('.pid'))).toEqual([])
  const order: Part[] = ['runner', 'server', 'web']
  expect(w.ends.map((e) => e.pid)).toEqual(
    order.filter((p) => started.includes(p)).map((p) => PIDS[p]),
  )
}

describe('a start that does not come up (background)', () => {
  interface Row extends Board {
    name: string
    platform: NodeJS.Platform
    failing: Part
    line: string
    /** When the check gives up, in ms. */
    after: number
  }
  const ROWS: Row[] = [
    {
      name: "the server's health never answers",
      platform: 'linux',
      answers: { [HEALTH]: { status: 500 }, [WEB]: { status: 200 } },
      claimingAt: 1_000,
      logs: { server: 'listening\nError: the database refused\n' },
      failing: 'server',
      line: '✗ The server did not come up: /api/health did not answer.\n',
      after: 60_000,
    },
    {
      name: 'the web app never answers',
      platform: 'win32',
      answers: { [HEALTH]: { status: 200 } },
      claimingAt: 1_000,
      logs: { web: 'vite: port 5174 is in use\n' },
      failing: 'web',
      line: '✗ The web app did not come up on port 5174.\n',
      after: 60_000,
    },
    {
      name: 'the runner never says it is claiming',
      platform: 'darwin',
      answers: UP.answers,
      logs: { runner: 'board-cli: RUNNER_KEY is not set\n' },
      failing: 'runner',
      line: '✗ The runner did not come up: it is not claiming.\n',
      after: 60_000,
    },
    {
      name: 'a part whose root dies at once fails at once',
      platform: 'linux',
      ...UP,
      dies: 'web',
      logs: { web: 'node: bad option\n' },
      failing: 'web',
      line: '✗ The web app did not come up on port 5174.\n',
      after: 0,
    },
  ]

  it.each(ROWS)('$name', async ({ name: _, failing, line, after, ...o }) => {
    const { w, m } = boardWorld(o)
    let died: unknown
    try {
      await background(m)
    } catch (error) {
      died = error
    }
    expect(died).toBeInstanceOf(Died)
    expect(died).toMatchObject({
      message: 'Nothing was left running.',
      hint: 'Fix the cause above, then:  ./run dev',
    })
    expect(w.elapsed).toBeGreaterThanOrEqual(after)
    // The runner's 30 s to stop by itself comes after the check gives up.
    expect(w.elapsed).toBeLessThan(after + 35_000)
    const err = w.err.join('')
    expect(err).toContain(line)
    expect(err).toContain(`The end of .run/${failing}.log:\n`)
    expect(err).toContain(o.logs?.[failing] ?? '')
    expectAllStopped(
      w,
      (['server', 'web', 'runner'] as Part[]).filter((p) => p !== o.dies),
    )
  })

  it('shows the last 20 lines of the failing log', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const { w, m } = boardWorld({
      platform: 'linux',
      answers: { [WEB]: { status: 200 } },
      claimingAt: 0,
      logs: { server: `${lines.join('\n')}\n` },
    })
    await expect(background(m)).rejects.toBeInstanceOf(Died)
    const err = w.err.join('')
    expect(err).toContain(`${lines.slice(-20).join('\n')}\n`)
    expect(err).not.toContain('line 10\n')
  })
})

describe('a start that comes up (background)', () => {
  it('records each part with the start time the OS gave, and says where it runs', async () => {
    const { w, m } = boardWorld({ platform: 'win32', ...UP })
    const spawnPart = m.spawnPart
    const started = new Date(2026, 11, 8, 14, 59, 58, 250)
    await background({
      ...m,
      spawnPart: (part, logFile) => {
        const pid = spawnPart(part, logFile)
        if (pid !== null) w.procs.set(pid, { pid, command: 'node.exe', startedAt: started })
        return pid
      },
    })
    for (const part of ['server', 'web', 'runner'] as Part[]) {
      const rec = JSON.parse(readFileSync(join(w.runDir, `${part}.pid`), 'utf8'))
      expect(rec).toEqual({ pid: PIDS[part], startedAt: started.toISOString() })
      expect(readFileSync(join(w.runDir, `${part}.log`), 'utf8')).toMatch(
        /^── \.\/run dev started 2026-\d\d-\d\dT\d\d:\d\d:\d\dZ ──\n/,
      )
    }
    expect(w.out).toEqual([
      '→ Starting the server, the web app and the runner',
      '✓ Running in the background',
    ])
    expect(w.notes).toEqual(['http://127.0.0.1:5174   logs: .run/*.log   stop: ./run stop'])
    expect(w.ends).toEqual([])
  })

  it("uses the server's PORT for its health", async () => {
    const { w, m } = boardWorld({
      platform: 'linux',
      env: { PORT: '4200' },
      answers: { 'http://127.0.0.1:4200/api/health': { status: 204 }, [WEB]: { status: 404 } },
      claimingAt: 500,
    })
    await background(m)
    expect(w.out.at(-1)).toBe('✓ Running in the background')
  })
})

describe('watching that the parts are alive', () => {
  const pidFiles = (w: World) => readdirSync(w.runDir).filter((f) => f.endsWith('.pid'))

  it.each<{ name: string; parts: Part[] }>([
    { name: 'the whole board', parts: ['server', 'web', 'runner'] },
    { name: 'the runner alone', parts: ['runner'] },
  ])('Windows, $name: the watch asks only whether each pid exists', async ({ parts }) => {
    let from: { runs: number; kills: number } | undefined
    let seen: { runs: World['runs']; kills: World['kills'] } | undefined
    const { w, m } = boardWorld({
      platform: 'win32',
      ...UP,
      tick: (self, elapsed) => {
        if (from === undefined && elapsed >= 5_000)
          from = { runs: self.runs.length, kills: self.kills.length }
        if (seen === undefined && elapsed >= 60_000) {
          // Taken before the signal, so the stop's own looks are not counted.
          seen = { runs: self.runs.slice(from?.runs), kills: self.kills.slice(from?.kills) }
          self.signals.emit('SIGINT')
        }
      },
    })
    expect(await foreground(m, parts)).toBe(130)
    expect(seen?.runs).toEqual([])
    const asked = new Set(seen?.kills.filter((k) => k.signal === 0).map((k) => k.pid))
    expect([...asked].sort()).toEqual(parts.map((p) => PIDS[p]).sort())
  })

  it('Windows, --bg: PowerShell runs only for the start time of each part', async () => {
    const { w, m } = boardWorld({
      platform: 'win32',
      answers: { [HEALTH]: { status: 200, from: 5_000 }, [WEB]: { status: 200, from: 5_000 } },
      claimingAt: 1_000,
    })
    await background(m)
    const asked = w.runs
      .filter((r) => r.command.endsWith('powershell.exe'))
      .map((r) => Number(/ProcessId=(\d+)/.exec(r.args.join(' '))?.[1]))
    expect(asked).toEqual([PIDS.server, PIDS.web, PIDS.runner])
  })

  it('Windows: the start check gives up at once on a part that has exited', async () => {
    const { w, m } = boardWorld({
      platform: 'win32',
      answers: { [HEALTH]: { status: 200 } },
      claimingAt: 1_000,
      tick: (self, elapsed) => {
        if (elapsed >= 2_000) self.end(PIDS.web)
      },
    })
    await expect(background(m)).rejects.toBeInstanceOf(Died)
    expect(w.err.join('')).toContain('✗ The web app did not come up on port 5174.\n')
    expect(w.endedAt[0]).toBeLessThan(35_000)
  })

  it.each<{ name: string; platform: NodeJS.Platform }>([
    { name: 'Windows: its pid', platform: 'win32' },
    { name: 'Ubuntu: its group id', platform: 'linux' },
  ])('$name taken after a part exited does not bring it back', async ({ platform }) => {
    const { w, m } = boardWorld({
      platform,
      ...UP,
      tick: (self, elapsed) => {
        if (elapsed === 5_000) self.end(PIDS.web)
        if (elapsed === 6_000) {
          self.procs.set(PIDS.web, { pid: PIDS.web, command: 'node.exe', startedAt: self.now() })
          if (platform !== 'win32') self.groups.add(PIDS.web)
        }
        if (elapsed === 8_000) {
          self.end(PIDS.server)
          self.end(PIDS.runner)
        }
      },
    })
    expect(await foreground(m)).toBe(0)
    expect(w.ends).toEqual([])
    expect(pidFiles(w)).toEqual([])
  })

  it('Ubuntu: a part whose launcher has gone is alive while its group is', async () => {
    const { w, m } = boardWorld({
      platform: 'linux',
      ...UP,
      tick: (self, elapsed) => {
        if (elapsed === 5_000) self.procs.delete(PIDS.web)
        if (elapsed === 6_000) {
          self.end(PIDS.server)
          self.end(PIDS.runner)
        }
        if (elapsed === 10_000) self.groups.delete(PIDS.web)
      },
    })
    expect(await foreground(m)).toBe(0)
    expect(w.elapsed).toBeGreaterThanOrEqual(10_000)
    expect(w.ends).toEqual([])
    expect(pidFiles(w)).toEqual([])
  })

  it('Windows: parts whose pid files are gone are gone', async () => {
    const { w, m } = boardWorld({
      platform: 'win32',
      ...UP,
      tick: (self, elapsed) => {
        if (elapsed === 5_000)
          for (const file of pidFiles(self)) rmSync(join(self.runDir, file), { force: true })
      },
    })
    expect(await foreground(m)).toBe(0)
    expect(w.procs.size).toBe(3)
  })

  it('Windows: the stop ends nothing for a pid another process has taken', async () => {
    const { w, m } = boardWorld({
      platform: 'win32',
      ...UP,
      tick: (self, elapsed) => {
        if (elapsed === 5_000)
          self.procs.set(PIDS.web, { pid: PIDS.web, command: 'node.exe', startedAt: self.now() })
        if (elapsed === 6_000) self.signals.emit('SIGINT')
      },
    })
    expect(await foreground(m)).toBe(130)
    expectAllStopped(w, ['server', 'runner'])
  })
})

describe('the foreground', () => {
  interface Row {
    name: string
    platform: NodeJS.Platform
    signal: string
    /**
     * When the signal comes, in ms: once the board is up, or during the start check, where the
     * runner never claims, so only the signal ends the check before its 60 s.
     */
    at: number
  }
  const ROWS: Row[] = [
    { name: 'Ubuntu: Ctrl-C', platform: 'linux', signal: 'SIGINT', at: 5_000 },
    { name: 'Ubuntu: SIGTERM', platform: 'linux', signal: 'SIGTERM', at: 5_000 },
    { name: 'macOS: the terminal closed', platform: 'darwin', signal: 'SIGHUP', at: 5_000 },
    { name: 'Windows: Ctrl-C', platform: 'win32', signal: 'SIGINT', at: 5_000 },
    { name: 'Windows: Ctrl-Break', platform: 'win32', signal: 'SIGBREAK', at: 5_000 },
    { name: 'Windows: the console window closed', platform: 'win32', signal: 'SIGHUP', at: 5_000 },
    { name: 'Ubuntu: its output closed', platform: 'linux', signal: OUTPUT_LOST, at: 5_000 },
    { name: 'Windows: its output closed', platform: 'win32', signal: OUTPUT_LOST, at: 5_000 },
    { name: 'Ubuntu: Ctrl-C during the start check', platform: 'linux', signal: 'SIGINT', at: 500 },
    {
      name: 'Windows: Ctrl-C during the start check',
      platform: 'win32',
      signal: 'SIGINT',
      at: 500,
    },
  ]

  it.each(ROWS)(
    '$name stops the board, runner first, and gives 130',
    async ({ platform, signal, at }) => {
      let sent = false
      const comesUp = at > UP.claimingAt
      const { w, m } = boardWorld({
        platform,
        answers: UP.answers,
        ...(comesUp ? { claimingAt: UP.claimingAt } : {}),
        tick: (self, elapsed) => {
          if (!sent && elapsed >= at) {
            sent = true
            self.signals.emit(signal)
          }
        },
      })
      expect(await foreground(m)).toBe(130)
      expectAllStopped(w, ['server', 'web', 'runner'])
      expect(w.ends[0]?.requested).toBe(true)
      expect(w.out.includes('✓ Board on http://127.0.0.1:5174')).toBe(comesUp)
      // The runner is ended after its 30 s to stop by itself, counted from the signal.
      expect(w.endedAt[0]).toBeLessThan(at + 30_000 + 1_000)
      expect(w.signals.listenerCount(signal)).toBe(0)
    },
  )

  it('stops the board and gives 0 once every part has exited', async () => {
    const { w, m } = boardWorld({
      platform: 'linux',
      ...UP,
      tick: (self, elapsed) => {
        if (elapsed >= 10_000) for (const pid of Object.values(PIDS)) self.end(pid)
      },
    })
    expect(await foreground(m)).toBe(0)
    expect(w.out).toContain('✓ Board on http://127.0.0.1:5174')
    expect(w.notes).toContain('Ctrl-C stops the server, the web app and the runner')
    expect(readdirSync(w.runDir).filter((f) => f.endsWith('.pid'))).toEqual([])
    expect(w.ends).toEqual([])
  })

  it("shows each part's log lines with its prefix, from the start, as they come", async () => {
    const { w, m } = boardWorld({
      platform: 'linux',
      ...UP,
      logs: { server: 'server says hi\n', web: 'web says hi\nand a half' },
      tick: (self, elapsed) => {
        if (elapsed === 2_000) appendFileSync(join(self.runDir, 'web.log'), ' line\n')
        if (elapsed >= 5_000) for (const pid of Object.values(PIDS)) self.end(pid)
      },
    })
    await foreground(m)
    const shown = w.out.join('')
    expect(shown).toContain('[server] ── ./run dev started ')
    expect(shown).toContain('[server] server says hi\n')
    expect(shown).toContain('[web]    web says hi\n')
    expect(shown).toContain('[web]    and a half line\n')
    expect(shown).toContain('[runner] board-cli: claiming from http://127.0.0.1:4100\n')
  })

  it('a part that does not come up stops the board and shows why', async () => {
    const { w, m } = boardWorld({ platform: 'linux', answers: UP.answers })
    await expect(foreground(m)).rejects.toMatchObject({ message: 'Nothing was left running.' })
    expect(w.err.join('')).toContain('✗ The runner did not come up: it is not claiming.\n')
    expectAllStopped(w, ['server', 'web', 'runner'])
    expect(existsSync(w.stopRequest)).toBe(true)
  })
})
