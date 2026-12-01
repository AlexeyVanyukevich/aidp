import { describe, expect, it } from 'vitest'
import { boardHome, describeProcess, endTree, isAlive, type ProcessHost } from '../../src/index.js'

/** A host whose processes are a table: what each pid answers, and every call made. */
function fakeHost(
  answer: (command: string, args: string[]) => { status: number | null; stdout: string } = () => ({
    status: 0,
    stdout: '',
  }),
  living: Set<number> = new Set(),
) {
  const runs: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = []
  const kills: { pid: number; signal: NodeJS.Signals | 0 }[] = []
  const host: ProcessHost = {
    run: (command, args, env) => {
      runs.push({ command, args, ...(env === undefined ? {} : { env }) })
      return answer(command, args)
    },
    kill: (pid, signal) => {
      kills.push({ pid, signal })
      const there = living.has(pid)
      if (signal === 'SIGKILL') living.delete(pid)
      return there
    },
  }
  return { host, runs, kills }
}

describe('endTree', () => {
  it('ends a Windows tree with taskkill /T /F, from the system directory', async () => {
    const { host, runs, kills } = fakeHost()
    await endTree(4242, { platform: 'win32', host, graceMs: 0, env: { SystemRoot: 'C:\\Win' } })
    expect(runs).toEqual([
      { command: 'C:\\Win\\System32\\taskkill.exe', args: ['/T', '/F', '/PID', '4242'] },
    ])
    expect(kills).toEqual([])
  })

  it.each(['linux', 'darwin'] as const)(
    '%s: SIGTERM to the group, then SIGKILL once the grace is over',
    async (platform) => {
      const { host, kills } = fakeHost(undefined, new Set([-77]))
      await endTree(77, { platform, host, graceMs: 30 })
      expect(kills[0]).toEqual({ pid: -77, signal: 'SIGTERM' })
      expect(kills.at(-1)).toEqual({ pid: -77, signal: 'SIGKILL' })
    },
  )

  it('sends no SIGKILL to a group that ended at SIGTERM', async () => {
    const living = new Set([-78])
    const { host, kills } = fakeHost(undefined, living)
    const term = host.kill
    host.kill = (pid, signal) => {
      const there = term(pid, signal)
      if (signal === 'SIGTERM') living.delete(pid)
      return there
    }
    await endTree(78, { platform: 'linux', host, graceMs: 1_000 })
    expect(kills.map((k) => k.signal)).not.toContain('SIGKILL')
  })

  it('ends a process that leads no group by its own pid', async () => {
    const { host, kills } = fakeHost(undefined, new Set([79]))
    await endTree(79, { platform: 'linux', host, graceMs: 0 })
    expect(kills).toContainEqual({ pid: 79, signal: 'SIGTERM' })
    expect(kills).toContainEqual({ pid: 79, signal: 'SIGKILL' })
  })

  it('does nothing more for a process already gone', async () => {
    const { host, kills } = fakeHost()
    await endTree(80, { platform: 'linux', host, graceMs: 0 })
    expect(kills.map((k) => k.signal)).not.toContain('SIGKILL')
  })
})

describe('isAlive', () => {
  it('asks with signal 0', () => {
    const { host, kills } = fakeHost(undefined, new Set([5]))
    expect(isAlive(5, host)).toBe(true)
    expect(isAlive(6, host)).toBe(false)
    expect(kills).toEqual([
      { pid: 5, signal: 0 },
      { pid: 6, signal: 0 },
    ])
  })
})

describe('describeProcess', () => {
  interface Row {
    name: string
    platform: NodeJS.Platform
    stdout: string
    status?: number
    is: { command: string; startedAt: Date } | null
  }
  const ROWS: Row[] = [
    {
      name: 'Ubuntu: lstart, then the whole command line',
      platform: 'linux',
      stdout: 'Tue Dec  1 13:31:09 2026 /usr/bin/node -e setTimeout(() => {}, 1) claude\n',
      is: {
        command: '/usr/bin/node -e setTimeout(() => {}, 1) claude',
        startedAt: new Date(2026, 11, 1, 13, 31, 9),
      },
    },
    {
      name: 'macOS: a two-digit day',
      platform: 'darwin',
      stdout: 'Mon Nov 30 09:05:00 2026     /Users/u/.local/bin/claude -p\n',
      is: { command: '/Users/u/.local/bin/claude -p', startedAt: new Date(2026, 10, 30, 9, 5, 0) },
    },
    {
      name: 'Windows: the creation time in UTC, then the program name',
      platform: 'win32',
      stdout: '2026-12-01T13:31:09.1234567Z\r\nclaude.exe\r\n',
      is: { command: 'claude.exe', startedAt: new Date('2026-12-01T13:31:09.123Z') },
    },
    { name: 'Ubuntu: no such process', platform: 'linux', stdout: '', status: 1, is: null },
    { name: 'Windows: no such process', platform: 'win32', stdout: '', is: null },
    {
      name: 'Ubuntu: a line that does not parse',
      platform: 'linux',
      stdout: 'garbage\n',
      is: null,
    },
  ]
  it.each(ROWS)('$name', ({ platform, stdout, status, is }) => {
    const { host } = fakeHost(() => ({ status: status ?? 0, stdout }))
    expect(describeProcess(9, { platform, host })).toEqual(is)
  })

  it('reads ps in the C locale, so lstart is never translated', () => {
    const { host, runs } = fakeHost()
    describeProcess(9, { platform: 'linux', host })
    expect(runs[0]).toMatchObject({ command: 'ps', args: ['-o', 'lstart=,command=', '-p', '9'] })
    expect(runs[0]?.env?.LC_ALL).toBe('C')
  })

  it('asks Windows through PowerShell, for that pid alone', () => {
    const { host, runs } = fakeHost()
    describeProcess(9, { platform: 'win32', host })
    expect(runs[0]?.command).toBe('powershell.exe')
    expect(runs[0]?.args.join(' ')).toContain('ProcessId=9')
  })
})

describe('boardHome', () => {
  it.each([
    { env: {}, is: '/home/u/.aidp' },
    { env: { BOARD_HOME: '' }, is: '/home/u/.aidp' },
    { env: { BOARD_HOME: '  /srv/board ' }, is: '/srv/board' },
  ])('$env gives $is', ({ env, is }) => {
    expect(boardHome(env, '/home/u').replaceAll('\\', '/')).toBe(is)
  })
})
