// A machine for `./run`'s logic whose processes, ports and clock are a table, and whose core
// throws where the real one exits. Shared by the run-*.test.ts datasets.
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProcessHost } from '@board/platform'
import type { Core, Machine, Part } from '../../src/run.js'

export interface Proc {
  pid: number
  /** The whole command line on macOS and Ubuntu, the program name on Windows. */
  command: string
  startedAt: Date
}

/** What the core's `die` throws in a dataset, in place of exiting. */
export class Died extends Error {
  readonly hint: string | undefined
  constructor(message: string, hint: string | undefined) {
    super(message)
    this.hint = hint
  }
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number) => String(n).padStart(2, '0')

/** A start time as `ps -o lstart=` prints it in the C locale, in local time. */
function lstart(d: Date): string {
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`
}

const NETSTAT_HEAD =
  '\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n'

export interface WorldOptions {
  platform: NodeJS.Platform
  procs?: Proc[]
  /** Process groups alive on macOS and Ubuntu, by their leader's pid. */
  groups?: number[]
  /** The pids the OS names as listening on each port. */
  ports?: Record<number, number[]>
  /** Ports that answer a connection. */
  answering?: number[]
  /** Pids `endTree` leaves running. */
  sticky?: number[]
  env?: NodeJS.ProcessEnv
  /** Called after every sleep, with the clock's milliseconds since the start. */
  tick?: (world: World, elapsedMs: number) => void
  /** The status each command the core runs or asks gives, by `commandLine`; 0 when not named. */
  statuses?: Record<string, number>
  /** The programs on PATH, for `findProgram`. */
  programs?: string[]
  /** Whether the core's `needEnv` created `.env`. */
  envCreated?: boolean
  /** What `runNode` gives, Chromium's probe; 0 when not set. */
  node?: number
  /** The status every GET answers with; none when not set. */
  health?: number
  /** The lines a step's command prints, by `commandLine`; none when not named. */
  output?: Record<string, string[]>
  /** What the core's `ask` answers, by `commandLine`, beyond a status of 0 and no output. */
  asks?: Record<string, { status: number; stdout: string }>
}

/** A command as a row names it: `<cwd>: <name> <args>`, the cwd only when one is given. */
export const commandLine = (name: string, args: string[] = [], cwd?: unknown) =>
  `${typeof cwd === 'string' ? `${cwd}: ` : ''}${[name, ...args].join(' ')}`

export class World {
  readonly platform: NodeJS.Platform
  readonly procs = new Map<number, Proc>()
  readonly groups = new Set<number>()
  readonly ports: Record<number, number[]>
  readonly answering: Set<number>
  readonly sticky: Set<number>
  readonly dir = mkdtempSync(join(tmpdir(), 'run-world-'))
  readonly runDir = join(this.dir, '.run')
  readonly home = join(this.dir, 'home')
  readonly start = new Date(2026, 11, 8, 15, 0, 0)
  elapsed = 0
  readonly runs: { command: string; args: string[] }[] = []
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = []
  /** Each `endTree` call, and whether the runner's stop request existed when it was made. */
  readonly ends: { pid: number; graceMs: number; requested: boolean }[] = []
  /** When each `endTree` was made, in ms since the start. */
  readonly endedAt: number[] = []
  readonly out: string[] = []
  readonly err: string[] = []
  readonly notes: string[] = []
  readonly signals = new EventEmitter()
  readonly env: NodeJS.ProcessEnv
  /** Each command the core ran, and the `DATABASE_URL` it was given, if any. */
  readonly commands: { line: string; database?: string }[] = []
  /** How many times the core was asked to check for Docker. */
  dockerChecks = 0
  /** Each command the core asked. */
  readonly asked: string[] = []
  readonly envFile = join(this.dir, '.env')
  private readonly tick: WorldOptions['tick']
  private readonly o: WorldOptions

  constructor(o: WorldOptions) {
    this.o = o
    this.platform = o.platform
    for (const p of o.procs ?? []) this.procs.set(p.pid, p)
    for (const g of o.groups ?? []) this.groups.add(g)
    this.ports = o.ports ?? {}
    this.answering = new Set(o.answering ?? [])
    this.sticky = new Set(o.sticky ?? [])
    this.env = { BOARD_HOME: this.home, ...o.env }
    this.tick = o.tick
    // What the core's needEnv leaves: a .env, here an empty one.
    writeFileSync(this.envFile, '')
  }

  now(): Date {
    return new Date(this.start.getTime() + this.elapsed)
  }

  get stopRequest(): string {
    return join(this.home, 'runner.stop')
  }

  /** Ends a process and the group it leads. */
  end(pid: number): void {
    this.procs.delete(pid)
    this.groups.delete(pid)
  }

  private answer(command: string, args: string[]): { status: number | null; stdout: string } {
    const name = command.split(/[\\/]/).pop() ?? command
    if (name === 'ps') {
      const proc = this.procs.get(Number(args.at(-1)))
      return proc === undefined
        ? { status: 1, stdout: '' }
        : { status: 0, stdout: `${lstart(proc.startedAt)} ${proc.command}\n` }
    }
    if (name === 'powershell.exe') {
      const pid = Number(/ProcessId=(\d+)/.exec(args.join(' '))?.[1])
      const proc = this.procs.get(pid)
      return {
        status: 0,
        stdout: proc === undefined ? '' : `${proc.startedAt.toISOString()}\r\n${proc.command}\r\n`,
      }
    }
    if (name === 'netstat.exe') {
      if (args.at(-1) !== 'TCP') return { status: 0, stdout: NETSTAT_HEAD }
      const rows = Object.entries(this.ports).flatMap(([port, pids]) =>
        pids.map(
          (pid) =>
            `  TCP    127.0.0.1:${port}         0.0.0.0:0              LISTENING       ${pid}\r\n`,
        ),
      )
      return { status: 0, stdout: NETSTAT_HEAD + rows.join('') }
    }
    if (name === 'lsof') {
      const port = Number(/-iTCP:(\d+)/.exec(args.join(' '))?.[1])
      const pids = this.ports[port] ?? []
      return { status: pids.length > 0 ? 0 : 1, stdout: pids.map((p) => `${p}\n`).join('') }
    }
    return { status: null, stdout: '' }
  }

  readonly host: ProcessHost = {
    run: (command, args) => {
      this.runs.push({ command, args })
      return this.answer(command, args)
    },
    kill: (pid, signal) => {
      this.kills.push({ pid, signal })
      return pid < 0 ? this.groups.has(-pid) : this.procs.has(pid)
    },
  }

  readonly core: Core = {
    BOLD: '',
    DIM: '',
    RED: '',
    GREEN: '',
    YELLOW: '',
    OFF: '',
    step: (text) => void this.out.push(`→ ${text}`),
    ok: (text) => void this.out.push(`✓ ${text}`),
    note: (text) => void this.notes.push(text),
    die: (message, hint) => {
      throw new Died(message, hint)
    },
    findProgram: (name) => (this.o.programs?.includes(name) ? `/usr/bin/${name}` : null),
    startOf: () => null,
    ask: (name, args, options) => {
      const line = commandLine(name, args, options?.cwd)
      this.asked.push(line)
      const answer = this.o.asks?.[line]
      if (answer !== undefined) return { ...answer, stderr: '' }
      return { status: this.o.statuses?.[line] ?? 0, stdout: '', stderr: '' }
    },
    run: (name, args, options) => {
      const line = commandLine(name, args, options?.cwd)
      const database = options?.env?.DATABASE_URL
      this.commands.push(database === undefined ? { line } : { line, database })
      return this.o.statuses?.[line] ?? 0
    },
    loadEnvFile: () => {},
    needEnv: () => this.o.envCreated ?? false,
    needDocker: () => {
      this.dockerChecks++
    },
    needNode: () => {},
    needDeps: () => {},
    needPlugins: () => {},
    needHooks: () => {},
  }

  machine(overrides: Partial<Machine> = {}): Machine {
    return {
      core: this.core,
      platform: this.platform,
      env: this.env,
      homedir: this.dir,
      runDir: this.runDir,
      envFile: this.envFile,
      host: this.host,
      runNode: () => this.o.node ?? 0,
      spawnPart: () => null,
      endTree: async (pid, graceMs) => {
        this.ends.push({ pid, graceMs, requested: existsSync(this.stopRequest) })
        this.endedAt.push(this.elapsed)
        if (!this.sticky.has(pid)) this.end(pid)
      },
      get: async () => this.o.health ?? null,
      listening: async (port) => this.answering.has(port),
      sleep: async (ms) => {
        this.elapsed += ms
        // A loop that never ends fails its row rather than hanging the suite.
        if (this.elapsed > 600_000) throw new Error('the clock ran past 10 minutes')
        this.tick?.(this, this.elapsed)
      },
      now: () => this.now(),
      signals: this.signals,
      write: (text) => void this.out.push(text),
      error: (text) => void this.err.push(text),
      // A step streams its lines as it runs, so they land in `out` in order, and keeps them.
      runStep: async (name, args, options) => {
        const line = commandLine(name, args, options?.cwd)
        this.commands.push({ line })
        const lines = this.o.output?.[line] ?? []
        for (const l of lines) this.out.push(`${l}\n`)
        return { status: this.o.statuses?.[line] ?? 0, tail: lines }
      },
      ...overrides,
    }
  }
}

/** A record as `./run` writes it. */
export const record = (pid: number, startedAt: Date | null) => JSON.stringify({ pid, startedAt })

/**
 * The launcher's command line on Ubuntu, as `ps` printed it in WSL Ubuntu on 2026-12-08, the
 * account's home renamed. macOS's rows reuse it until it is recorded there.
 */
export const launcher = (part: Part) =>
  `/home/owner/.local/aidp-node/bin/node /home/owner/aidp/platform/src/run-part.ts ${part}`

/** The title npm gives itself under the bash `./run`, as `ps` printed it in WSL Ubuntu on 2026-12-08. */
export const NPM_TITLE: Record<Part, string> = {
  server: 'npm run dev',
  web: 'npm run dev',
  runner: 'npm run daemon',
}
