import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findBoard, refusal, stopBoard, type Part } from '../../scripts/run.js'
import {
  Died,
  launcher,
  NPM_TITLE,
  record,
  World,
  type Proc,
  type WorldOptions,
} from './run-world.js'

const T = new Date(2026, 11, 8, 15, 0, 0)
const at = (seconds: number) => new Date(T.getTime() + seconds * 1000)
const HEADER = '✗ A board is already running here, or its ports are taken:\n'
const SERVER_TSX = '/home/owner/.local/aidp-node/bin/node --import tsx src/server.ts'
const VITE = '/home/owner/.local/aidp-node/bin/node /home/owner/aidp/node_modules/.bin/vite'

/** The three parts as `./run` started them on macOS or Ubuntu: launchers leading their groups. */
const LIVE_POSIX: { procs: Proc[]; groups: number[] } = {
  procs: [
    { pid: 101, command: launcher('runner'), startedAt: T },
    { pid: 102, command: launcher('server'), startedAt: T },
    { pid: 103, command: launcher('web'), startedAt: T },
  ],
  groups: [101, 102, 103],
}
const RECORDED: Partial<Record<Part, string>> = {
  runner: record(101, T),
  server: record(102, T),
  web: record(103, T),
}
/** The three launchers on Windows, whose start times carry milliseconds. */
const LIVE_WIN: Proc[] = [
  { pid: 101, command: 'node.exe', startedAt: new Date(T.getTime() + 120) },
  { pid: 102, command: 'node.exe', startedAt: new Date(T.getTime() + 340) },
  { pid: 103, command: 'node.exe', startedAt: new Date(T.getTime() + 560) },
]

function world(o: WorldOptions & { records?: Partial<Record<Part, string>> }): World {
  const w = new World(o)
  mkdirSync(w.runDir, { recursive: true })
  for (const [part, text] of Object.entries(o.records ?? {}))
    writeFileSync(join(w.runDir, `${part}.pid`), text)
  return w
}

/** Nothing was signalled but to ask, and nothing was ended. */
function expectNothingStopped(w: World) {
  expect(w.kills.filter((k) => k.signal !== 0)).toEqual([])
  expect(w.runs.filter((r) => /taskkill/i.test(r.command))).toEqual([])
  expect(w.ends).toEqual([])
}

describe('findBoard and refusal', () => {
  interface Row extends WorldOptions {
    name: string
    records?: Partial<Record<Part, string>>
    /** The refusal's lines before its die line, or null when `./run dev` starts. */
    lines: string[] | null
    hint?: string
  }
  const ROWS: Row[] = [
    {
      name: 'Ubuntu: three live recorded parts, and their ports held by their children',
      platform: 'linux',
      records: RECORDED,
      procs: [
        ...LIVE_POSIX.procs,
        { pid: 202, command: SERVER_TSX, startedAt: at(1) },
        { pid: 203, command: VITE, startedAt: at(1) },
      ],
      groups: LIVE_POSIX.groups,
      ports: { 4100: [202], 5174: [203] },
      answering: [4100, 5174],
      lines: [
        `  101  (recorded runner)\n    ${launcher('runner')}\n`,
        `  102  (recorded server)\n    ${launcher('server')}\n`,
        `  103  (recorded web)\n    ${launcher('web')}\n`,
        `  202  (port 4100)\n    ${SERVER_TSX}\n`,
        `  203  (port 5174)\n    ${VITE}\n`,
      ],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'Ubuntu: a start time 1 s off, as ps rounds it',
      platform: 'linux',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: launcher('server'), startedAt: at(1) }],
      groups: [102],
      lines: [`  102  (recorded server)\n    ${launcher('server')}\n`],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'macOS: a live recorded part',
      platform: 'darwin',
      records: { web: record(103, T) },
      procs: [{ pid: 103, command: launcher('web'), startedAt: T }],
      groups: [103],
      lines: [`  103  (recorded web)\n    ${launcher('web')}\n`],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'Windows: live parts, matched by name and start time',
      platform: 'win32',
      records: {
        runner: record(101, LIVE_WIN[0]?.startedAt ?? T),
        server: record(102, T),
        web: record(103, at(2)),
      },
      procs: LIVE_WIN,
      lines: [
        '  101  (recorded runner)\n    node.exe\n',
        '  102  (recorded server)\n    node.exe\n',
        '  103  (recorded web)\n    node.exe\n',
      ],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'Windows: the recorded server also holds its port',
      platform: 'win32',
      records: { server: record(102, T) },
      procs: LIVE_WIN,
      ports: { 4100: [102] },
      answering: [4100],
      lines: ['  102  (recorded server, port 4100)\n    node.exe\n'],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'Ubuntu: a live part the bash ./run recorded',
      platform: 'linux',
      records: { runner: '4241\n' },
      procs: [{ pid: 4241, command: NPM_TITLE.runner, startedAt: T }],
      groups: [4241],
      lines: ['  4241  (recorded runner)\n    npm run daemon\n'],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'macOS: a live part the bash ./run recorded',
      platform: 'darwin',
      records: { web: '4243' },
      procs: [{ pid: 4243, command: NPM_TITLE.web, startedAt: T }],
      groups: [4243],
      lines: ['  4243  (recorded web)\n    npm run dev\n'],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: 'Ubuntu: a port held by a pid the OS names',
      platform: 'linux',
      procs: [{ pid: 555, command: VITE, startedAt: T }],
      ports: { 5174: [555] },
      answering: [5174],
      lines: [`  555  (port 5174)\n    ${VITE}\n`],
      hint: './run stop knows none of these. End them, if you mean to:  kill 555',
    },
    {
      name: 'Windows: ports held by pids the OS names, one of them gone since',
      platform: 'win32',
      procs: [{ pid: 555, command: 'node.exe', startedAt: T }],
      ports: { 4100: [555], 5174: [556] },
      lines: ['  555  (port 4100)\n    node.exe\n', '  556  (port 5174)\n    (gone)\n'],
      hint: './run stop knows none of these. End them, if you mean to:  taskkill /T /F /PID 555 /PID 556',
    },
    {
      name: 'a port held with no pid named',
      platform: 'linux',
      answering: [5174],
      lines: ['  port 5174  (the OS does not say which process holds it)\n'],
      hint: 'Free port 5174, then run this again.',
    },
    {
      name: 'Ubuntu: a recorded server, and the web port held by something else',
      platform: 'linux',
      records: { server: record(102, T) },
      procs: [
        { pid: 102, command: launcher('server'), startedAt: T },
        { pid: 202, command: SERVER_TSX, startedAt: at(1) },
        { pid: 555, command: VITE, startedAt: T },
      ],
      groups: [102],
      ports: { 4100: [202], 5174: [555] },
      answering: [4100, 5174],
      lines: [
        `  102  (recorded server)\n    ${launcher('server')}\n`,
        `  202  (port 4100)\n    ${SERVER_TSX}\n`,
        `  555  (port 5174)\n    ${VITE}\n`,
      ],
      hint: 'Run ./run stop, then end the rest, if you mean to:  kill 555',
    },
    {
      name: "a recorded part's port answering with no holder named is taken as the part's",
      platform: 'linux',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: launcher('server'), startedAt: T }],
      groups: [102],
      answering: [4100],
      lines: [
        `  102  (recorded server)\n    ${launcher('server')}\n`,
        '  port 4100  (the OS does not say which process holds it)\n',
      ],
      hint: 'Stop the running one first:  ./run stop',
    },
    {
      name: "the server's port is PORT when it is set",
      platform: 'linux',
      env: { PORT: '4200' },
      procs: [{ pid: 555, command: SERVER_TSX, startedAt: T }],
      ports: { 4100: [777], 4200: [555] },
      lines: [`  555  (port 4200)\n    ${SERVER_TSX}\n`],
      hint: './run stop knows none of these. End them, if you mean to:  kill 555',
    },
    {
      name: 'Ubuntu: a dead recorded pid',
      platform: 'linux',
      records: { server: record(102, T) },
      lines: null,
    },
    {
      name: 'Ubuntu: a reused pid running another program',
      platform: 'linux',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: '/usr/bin/vim notes.md', startedAt: T }],
      groups: [102],
      lines: null,
    },
    {
      name: "Ubuntu: another part's launcher on the pid",
      platform: 'linux',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: launcher('web'), startedAt: T }],
      groups: [102],
      lines: null,
    },
    {
      name: 'Ubuntu: the launcher, started 3 s off',
      platform: 'linux',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: launcher('server'), startedAt: at(3) }],
      groups: [102],
      lines: null,
    },
    {
      name: 'Windows: a reused pid, another node.exe started 3 s off',
      platform: 'win32',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: 'node.exe', startedAt: at(3) }],
      lines: null,
    },
    {
      name: 'Windows: a reused pid, another program',
      platform: 'win32',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: 'chrome.exe', startedAt: T }],
      lines: null,
    },
    {
      name: 'a record whose part died at its start',
      platform: 'linux',
      records: { server: record(102, null) },
      procs: [{ pid: 102, command: launcher('server'), startedAt: T }],
      groups: [102],
      lines: null,
    },
    { name: 'no records, no ports', platform: 'win32', lines: null },
    {
      name: 'Windows: a bash record whose number is a live node.exe',
      platform: 'win32',
      records: { server: '102\n' },
      procs: [{ pid: 102, command: 'node.exe', startedAt: T }],
      lines: null,
    },
    {
      name: 'Ubuntu: a bash record whose leader is another program',
      platform: 'linux',
      records: { server: '4242' },
      procs: [{ pid: 4242, command: '/bin/bash', startedAt: T }],
      groups: [4242],
      lines: null,
    },
    {
      name: "Ubuntu: a bash record whose group is gone, its number another process's",
      platform: 'linux',
      records: { server: '4242' },
      procs: [{ pid: 4242, command: NPM_TITLE.server, startedAt: T }],
      lines: null,
    },
    {
      name: 'records that do not parse, or name group 1',
      platform: 'linux',
      records: { server: 'garbage', web: '1\n', runner: '{"pid":"x"}' },
      procs: [{ pid: 1, command: '/sbin/init', startedAt: T }],
      groups: [1],
      lines: null,
    },
  ]

  it.each(ROWS)('$name', async ({ lines, hint, ...o }) => {
    const w = world(o)
    const m = w.machine()
    const found = await findBoard(m)
    if (lines === null) {
      expect(found).toEqual([])
      refusal(m, found)
      expect(w.err).toEqual([])
    } else {
      let died: unknown
      try {
        refusal(m, found)
      } catch (error) {
        died = error
      }
      expect(died).toBeInstanceOf(Died)
      expect((died as Died).message).toBe('Not starting a second board.')
      expect((died as Died).hint).toBe(hint)
      expect(w.err).toEqual([HEADER, ...lines])
    }
    expectNothingStopped(w)
  })
})

describe('stopBoard', () => {
  interface Row extends WorldOptions {
    name: string
    records?: Partial<Record<Part, string>>
    /** Each `endTree` made, and whether the runner's stop request existed then. */
    ends: { pid: number; graceMs: number; requested: boolean }[]
    died?: { message: string; hint: string }
    /** The pid files left. */
    kept: Part[]
    notes?: string[]
    stopped?: boolean
  }
  const ROWS: Row[] = [
    {
      name: 'Ubuntu: the runner is asked first and ended after its wait; then the server and the web app',
      platform: 'linux',
      records: RECORDED,
      ...LIVE_POSIX,
      ends: [
        { pid: 101, graceMs: 5_000, requested: true },
        { pid: 102, graceMs: 30_000, requested: true },
        { pid: 103, graceMs: 30_000, requested: true },
      ],
      kept: [],
      stopped: true,
    },
    {
      name: 'Ubuntu: a runner that exits on its request gets no endTree',
      platform: 'linux',
      records: RECORDED,
      ...LIVE_POSIX,
      tick: (w, elapsed) => {
        if (existsSync(w.stopRequest) && elapsed >= 2_000) w.end(101)
      },
      ends: [
        { pid: 102, graceMs: 30_000, requested: true },
        { pid: 103, graceMs: 30_000, requested: true },
      ],
      kept: [],
      stopped: true,
    },
    {
      name: 'Windows: the runner asked first, then each part ended by taskkill',
      platform: 'win32',
      records: { runner: record(101, T), server: record(102, T), web: record(103, T) },
      procs: LIVE_WIN,
      ends: [
        { pid: 101, graceMs: 5_000, requested: true },
        { pid: 102, graceMs: 30_000, requested: true },
        { pid: 103, graceMs: 30_000, requested: true },
      ],
      kept: [],
      stopped: true,
    },
    {
      name: 'Windows: a runner whose pid comes back as another node.exe gets no taskkill',
      platform: 'win32',
      records: { runner: record(101, T), server: record(102, T), web: record(103, T) },
      procs: LIVE_WIN,
      tick: (w, elapsed) => {
        if (elapsed >= 2_000 && w.procs.get(101)?.startedAt.getTime() !== at(3).getTime())
          w.procs.set(101, { pid: 101, command: 'node.exe', startedAt: at(3) })
      },
      ends: [
        { pid: 102, graceMs: 30_000, requested: true },
        { pid: 103, graceMs: 30_000, requested: true },
      ],
      kept: [],
      stopped: true,
    },
    {
      name: 'Ubuntu: a part alive after every step fails stop, naming it, and keeps its pid file',
      platform: 'linux',
      records: RECORDED,
      ...LIVE_POSIX,
      sticky: [102],
      ends: [
        { pid: 101, graceMs: 5_000, requested: true },
        { pid: 102, graceMs: 30_000, requested: true },
      ],
      died: {
        message: "The server's processes (group 102) outlived SIGKILL.",
        hint: 'Look:  ps -g 102   — .run/server.pid is kept.',
      },
      kept: ['server', 'web'],
    },
    {
      name: 'Windows: a part alive after every step fails stop, naming it, and keeps its pid file',
      platform: 'win32',
      records: { web: record(103, T) },
      procs: LIVE_WIN,
      sticky: [103],
      ends: [{ pid: 103, graceMs: 30_000, requested: false }],
      died: {
        message: "The web's processes (103) outlived taskkill.",
        hint: 'Look:  tasklist /FI "PID eq 103"   — .run/web.pid is kept.',
      },
      kept: ['web'],
    },
    {
      name: 'no pid file, a dead one, a reused one and a broken one are passed over, their files removed',
      platform: 'linux',
      records: { server: record(102, T), web: record(103, T), runner: 'garbage' },
      procs: [{ pid: 103, command: '/usr/bin/vim notes.md', startedAt: T }],
      groups: [103],
      ends: [],
      kept: [],
      notes: [],
      stopped: false,
    },
    {
      name: 'Windows: a reused pid, another node.exe 3 s off, is passed over',
      platform: 'win32',
      records: { server: record(102, T) },
      procs: [{ pid: 102, command: 'node.exe', startedAt: at(3) }],
      ends: [],
      kept: [],
      stopped: false,
    },
    {
      name: 'Windows: bash records are removed with a note naming what holds the ports, nothing ended',
      platform: 'win32',
      records: { runner: '4241\n', server: '4242\n', web: '4243\n' },
      procs: [
        { pid: 4242, command: 'node.exe', startedAt: T },
        { pid: 47836, command: 'node.exe', startedAt: T },
      ],
      ports: { 4100: [47836] },
      answering: [4100, 5174],
      ends: [],
      kept: [],
      notes: [
        '.run/runner.pid, .run/server.pid and .run/web.pid were written by the bash ./run: their numbers are not Windows processes, so nothing was ended for them. The board that script started may still be running:',
        'port 4100: 47836 node.exe',
        'port 5174: taken (the OS does not say which process holds it)',
        './run did not end it.',
      ],
      stopped: false,
    },
    {
      name: 'Windows: one bash record, and nothing holds either port',
      platform: 'win32',
      records: { server: '4242' },
      procs: [{ pid: 4242, command: 'node.exe', startedAt: T }],
      ends: [],
      kept: [],
      notes: [
        '.run/server.pid was written by the bash ./run: its number is not a Windows process, so nothing was ended for it. The board that script started may still be running:',
        'nothing holds port 4100 or 5174',
        './run did not end it.',
      ],
      stopped: false,
    },
    {
      name: 'Ubuntu: a bash record is ended by its group',
      platform: 'linux',
      records: { server: '4242' },
      procs: [{ pid: 4242, command: NPM_TITLE.server, startedAt: T }],
      groups: [4242],
      ends: [{ pid: 4242, graceMs: 30_000, requested: false }],
      kept: [],
      notes: [],
      stopped: true,
    },
    {
      name: 'macOS: a bash runner is asked first, then ended by its group',
      platform: 'darwin',
      records: { runner: '4241' },
      procs: [{ pid: 4241, command: NPM_TITLE.runner, startedAt: T }],
      groups: [4241],
      ends: [{ pid: 4241, graceMs: 5_000, requested: true }],
      kept: [],
      stopped: true,
    },
  ]

  it.each(ROWS)('$name', async ({ ends, died, kept, notes, stopped, ...o }) => {
    const w = world(o)
    const result = stopBoard(w.machine())
    if (died === undefined) expect(await result).toBe(stopped)
    else await expect(result).rejects.toMatchObject(died)
    expect(w.ends).toEqual(ends)
    expect(readdirSync(w.runDir).sort()).toEqual(kept.map((part) => `${part}.pid`).sort())
    if (notes !== undefined) expect(w.notes).toEqual(notes)
    expect(w.kills.filter((k) => k.signal !== 0)).toEqual([])
  })

  it('waits 30 s for the runner before ending it, polling every 200 ms', async () => {
    const w = world({ platform: 'linux', records: { runner: record(101, T) }, ...LIVE_POSIX })
    const sleeps: number[] = []
    const m = w.machine()
    await stopBoard({
      ...m,
      sleep: async (ms) => {
        sleeps.push(ms)
        await m.sleep(ms)
      },
      endTree: async (pid, graceMs) => {
        expect(w.elapsed).toBeGreaterThanOrEqual(30_000)
        await m.endTree(pid, graceMs)
      },
    })
    expect(new Set(sleeps)).toEqual(new Set([200]))
    expect(w.ends.map((e) => e.pid)).toEqual([101])
  })

  it('polls every second on Windows, where each look starts PowerShell', async () => {
    const w = world({ platform: 'win32', records: { runner: record(101, T) }, procs: LIVE_WIN })
    const sleeps: number[] = []
    const m = w.machine()
    await stopBoard({ ...m, sleep: async (ms) => (sleeps.push(ms), m.sleep(ms)) })
    expect(new Set(sleeps)).toEqual(new Set([1_000]))
  })
})
