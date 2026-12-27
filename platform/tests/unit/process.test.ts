import { describe, expect, it } from 'vitest'
import {
  boardHome,
  runnerHome,
  describeProcess,
  endTree,
  isAlive,
  portHolders,
  type ProcessHost,
} from '../../src/index.js'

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

describe('portHolders', () => {
  // Each tool's output as recorded on 2026-12-08: netstat on Windows 11 with the board's server on
  // 4100, lsof and ss in WSL Ubuntu with a Node listening on 127.0.0.1 and ::1. macOS's lsof -t
  // prints the same one pid a line. The German state word and the 41000 row are written by hand.
  const HEAD =
    '\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n'
  const v4 = (...rows: string[]) => ({
    status: 0,
    stdout: HEAD + rows.map((r) => `${r}\r\n`).join(''),
  })
  const LISTEN_4100 = '  TCP    127.0.0.1:4100         0.0.0.0:0              LISTENING       47836'
  const LISTEN_135 = '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1968'
  const LISTEN_41000 = '  TCP    0.0.0.0:41000          0.0.0.0:0              LISTENING       5555'
  const WAIT_TO_4100 = '  TCP    127.0.0.1:63525        127.0.0.1:4100         TIME_WAIT       0'
  const WAIT_ON_4100 = '  TCP    127.0.0.1:4100         127.0.0.1:63530        TIME_WAIT       0'
  const SEEN_4100 = '  TCP    127.0.0.1:4100         127.0.0.1:63531        ESTABLISHED     47836'
  const ABHOEREN_4100 =
    '  TCP    127.0.0.1:4100         0.0.0.0:0              ABHÖREN         47836'
  const V6_4100 = '  TCP    [::1]:4100             [::]:0                 LISTENING       39360'
  const V6_ANY_4100 = '  TCP    [::]:4100              [::]:0                 LISTENING       47836'
  const SS = (pid: number) =>
    `LISTEN 0      511    127.0.0.1:4199 0.0.0.0:* users:(("MainThread",pid=${pid},fd=23))\n` +
    `LISTEN 0      511        [::1]:4199    [::]:* users:(("MainThread",pid=${pid},fd=24))\n`

  type Answer = { status: number | null; stdout: string }
  interface Row {
    name: string
    platform: NodeJS.Platform
    port: number
    /** What each tool answers: `netstat TCP`, `netstat TCPv6`, `lsof`, `ss`. A tool not named is not installed. */
    tools: Record<string, Answer>
    is: number[] | null
  }
  const ROWS: Row[] = [
    {
      name: 'Windows: an IPv4 listener',
      platform: 'win32',
      port: 4100,
      tools: { 'netstat TCP': v4(LISTEN_135, LISTEN_4100, WAIT_TO_4100), 'netstat TCPv6': v4() },
      is: [47836],
    },
    {
      name: 'Windows: an IPv6 listener',
      platform: 'win32',
      port: 4100,
      tools: { 'netstat TCP': v4(LISTEN_135), 'netstat TCPv6': v4(V6_4100) },
      is: [39360],
    },
    {
      name: 'Windows: one pid on both families is named once',
      platform: 'win32',
      port: 4100,
      tools: { 'netstat TCP': v4(LISTEN_4100), 'netstat TCPv6': v4(V6_ANY_4100) },
      is: [47836],
    },
    {
      name: 'Windows: TIME_WAIT and established rows on the port are not listeners',
      platform: 'win32',
      port: 4100,
      tools: { 'netstat TCP': v4(WAIT_TO_4100, WAIT_ON_4100, SEEN_4100), 'netstat TCPv6': v4() },
      is: [],
    },
    {
      name: 'Windows: port 41000 is not port 4100',
      platform: 'win32',
      port: 4100,
      tools: { 'netstat TCP': v4(LISTEN_41000), 'netstat TCPv6': v4() },
      is: [],
    },
    {
      name: 'Windows: a translated state word, found by its remote address',
      platform: 'win32',
      port: 4100,
      tools: { 'netstat TCP': v4(ABHOEREN_4100), 'netstat TCPv6': v4() },
      is: [47836],
    },
    {
      name: 'Windows: netstat does not start',
      platform: 'win32',
      port: 4100,
      tools: {},
      is: null,
    },
    {
      name: 'macOS: lsof names the pid',
      platform: 'darwin',
      port: 4100,
      tools: { lsof: { status: 0, stdout: '118173\n' } },
      is: [118173],
    },
    {
      name: 'macOS: lsof finds nothing',
      platform: 'darwin',
      port: 4100,
      tools: { lsof: { status: 1, stdout: '' } },
      is: [],
    },
    {
      name: 'macOS: no lsof',
      platform: 'darwin',
      port: 4100,
      tools: { ss: { status: 0, stdout: SS(1) } },
      is: null,
    },
    {
      name: 'Ubuntu: lsof names two pids',
      platform: 'linux',
      port: 4199,
      tools: { lsof: { status: 0, stdout: '118173\n118180\n' } },
      is: [118173, 118180],
    },
    {
      name: 'Ubuntu: lsof finds nothing',
      platform: 'linux',
      port: 4199,
      tools: { lsof: { status: 1, stdout: '' }, ss: { status: 0, stdout: SS(1) } },
      is: [],
    },
    {
      name: "Ubuntu: no lsof, so ss's pid fields, named once",
      platform: 'linux',
      port: 4199,
      tools: { ss: { status: 0, stdout: SS(118173) } },
      is: [118173],
    },
    {
      name: 'Ubuntu: no lsof, and ss finds nothing',
      platform: 'linux',
      port: 4199,
      tools: { ss: { status: 0, stdout: '' } },
      is: [],
    },
    {
      name: 'Ubuntu: neither tool',
      platform: 'linux',
      port: 4199,
      tools: {},
      is: null,
    },
  ]

  /** Which tool a run is, as the rows name it. */
  function tool(command: string, args: string[]): string {
    const name = command.split(/[\\/]/).pop() ?? command
    if (name === 'netstat.exe') return `netstat ${args.at(-1) ?? ''}`
    return name
  }

  it.each(ROWS)('$name', ({ platform, port, tools, is }) => {
    const { host } = fakeHost(
      (command, args) => tools[tool(command, args)] ?? { status: null, stdout: '' },
    )
    expect(portHolders(port, { platform, host, env: { SystemRoot: 'C:\\Win' } })).toEqual(is)
  })

  it('asks netstat from the system directory, for TCP and TCPv6, with pids', () => {
    const { host, runs } = fakeHost(() => v4())
    portHolders(4100, { platform: 'win32', host, env: { SystemRoot: 'C:\\Win' } })
    expect(runs.map((r) => [r.command, ...r.args])).toEqual([
      ['C:\\Win\\System32\\netstat.exe', '-ano', '-p', 'TCP'],
      ['C:\\Win\\System32\\netstat.exe', '-ano', '-p', 'TCPv6'],
    ])
  })

  it.each([
    { platform: 'darwin' as const, args: ['-nP', '-iTCP:4100', '-sTCP:LISTEN', '-t'] },
    { platform: 'linux' as const, args: ['-nP', '-iTCP:4100', '-sTCP:LISTEN', '-t'] },
  ])('asks lsof on $platform for listeners on the port alone', ({ platform, args }) => {
    const { host, runs } = fakeHost(() => ({ status: 1, stdout: '' }))
    portHolders(4100, { platform, host })
    expect(runs).toEqual([{ command: 'lsof', args }])
  })

  it("falls back to ss on Ubuntu with the port's filter", () => {
    const { host, runs } = fakeHost((command) =>
      command === 'ss' ? { status: 0, stdout: '' } : { status: null, stdout: '' },
    )
    portHolders(4100, { platform: 'linux', host })
    expect(runs[1]).toEqual({ command: 'ss', args: ['-Hltnp', 'sport = :4100'] })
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

describe('runnerHome', () => {
  it.each([
    { url: undefined, set: undefined, is: '/home/u/.aidp' },
    { url: 'http://127.0.0.1:4100', set: undefined, is: '/home/u/.aidp' },
    { url: 'http://localhost:9000', set: undefined, is: '/home/u/.aidp' },
    { url: 'http://[::1]:4100', set: undefined, is: '/home/u/.aidp' },
    {
      url: 'https://Board.Example.com/',
      set: undefined,
      is: '/home/u/.aidp/boards/board.example.com',
    },
    {
      url: 'https://board.example.com:8443',
      set: undefined,
      is: '/home/u/.aidp/boards/board.example.com-8443',
    },
    { url: 'https://board.example.com', set: '/elsewhere', is: '/elsewhere' },
  ])('is $is for BOARD_URL $url and BOARD_HOME $set', ({ url, set, is }) => {
    const env = { BOARD_URL: url, BOARD_HOME: set }
    expect(runnerHome(env, '/home/u').replaceAll('\\', '/')).toBe(is)
  })
})
