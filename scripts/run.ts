// `./run`'s logic: the board's parts started, found and stopped, and the scenarios. The `run` entry
// loads this file with plain Node, through type stripping, before any install has run: so it is
// erasable syntax only, with no relative imports, and it takes `@board/platform` by the package's
// own name. Everything it touches outside its own files comes in as a `Machine`, so its datasets
// run on any OS.
import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  describeProcess,
  endTree,
  isAlive,
  nodeHost,
  portHolders,
  runnerHome,
  STOP_REQUEST,
  type ProcessHost,
} from '@board/platform'

/**
 * What `./run` takes from charter's Node core, `charter/core/lib`: only what is used of it, and
 * injected, so a dataset can stub `die` to throw and `run`, `ask` and `startOf` to record.
 */
export interface Core {
  BOLD: string
  DIM: string
  RED: string
  GREEN: string
  YELLOW: string
  OFF: string
  step(text: string): void
  ok(text: string): void
  note(text: string): void
  die(message: string, hint?: string): never
  findProgram(name: string): string | null
  startOf(name: string, args?: string[]): { file: string; args: string[]; viaCmd: boolean } | null
  ask(
    name: string,
    args?: string[],
    options?: SpawnSyncOptions,
  ): { status: number | null; stdout: string; stderr: string } | null
  run(name: string, args?: string[], options?: SpawnSyncOptions): number
  loadEnvFile(): void
  needEnv(): boolean
  needDocker(): void
  needNode(): void
  needDeps(): void
  needPlugins(): void
  needHooks(): void
}

/** Everything `./run` touches outside its own files. `nodeMachine` is this machine's. */
export interface Machine {
  core: Core
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  homedir: string
  /** Where the parts' pid files and logs are: `.run` in the checkout. */
  runDir: string
  /** The checkout's `.env`. */
  envFile: string
  host: ProcessHost
  /** Runs this Node with `args`, its output ignored: its status, or null when it did not start. */
  runNode(args: string[]): number | null
  /** Starts a part's launcher, detached and hidden, appending to `logFile`: its pid, or null. */
  spawnPart(part: Part, logFile: string): number | null
  /** `@board/platform`'s `endTree`. */
  endTree(pid: number, graceMs: number): Promise<void>
  /** The status a GET answers with, or null for none within `timeoutMs`. */
  get(url: string, timeoutMs: number): Promise<number | null>
  /** Whether a connection to the port, on 127.0.0.1 or ::1, is answered. */
  listening(port: number): Promise<boolean>
  sleep(ms: number): Promise<void>
  now(): Date
  /** Emits SIGINT, SIGTERM, SIGHUP and SIGBREAK as this process receives them. */
  signals: EventEmitter
  /** To standard output. */
  write(text: string): void
  /** To standard error. */
  error(text: string): void
  /**
   * Runs a program as the core's `run` does, its output streamed to the terminal as it comes, and
   * gives its status and the last lines of that output. A program that cannot start gives 127.
   */
  runStep(
    name: string,
    args: string[],
    options?: { cwd?: string },
  ): Promise<{ status: number; tail: string[] }>
}

export type Part = 'server' | 'web' | 'runner'

/** The order the parts start in. */
export const START_ORDER: Part[] = ['server', 'web', 'runner']
/** The order `stop` takes: the runner first, so it can block its run while the server still answers. */
export const STOP_ORDER: Part[] = ['runner', 'server', 'web']

export const WEB_PORT = 5174

/** The server's port: `PORT`, else 4100. */
export const serverPort = (env: NodeJS.ProcessEnv) => Number(env.PORT || 4100)

// ── the parts' records ───────────────────────────────────────────────────────

/**
 * A part's pid file. `./run` writes `{"pid":<n>,"startedAt":"<ISO 8601>"}`, the start time being
 * the OS's own (null when the part died at its start). Digits alone were written by the bash
 * `./run`, a process-group id. Anything else is broken.
 */
export type PartRecord =
  | { kind: 'run'; pid: number; startedAt: Date | null }
  | { kind: 'bash'; pid: number }
  | { kind: 'missing' }
  | { kind: 'broken' }

/** A record that names a process. */
type LiveRecord = Extract<PartRecord, { pid: number }>

export const pidFile = (m: Machine, part: Part) => join(m.runDir, `${part}.pid`)

/** A usable pid: 0 and 1 never are, as a signal to group 1 goes to every process the owner has. */
const usable = (pid: unknown): pid is number => Number.isInteger(pid) && (pid as number) > 1

export function readRecord(file: string): PartRecord {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { kind: 'missing' }
  }
  if (/^\s*\d+\s*$/.test(text)) {
    const pid = Number(text.trim())
    return usable(pid) ? { kind: 'bash', pid } : { kind: 'broken' }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return { kind: 'broken' }
    const { pid, startedAt } = parsed as { pid?: unknown; startedAt?: unknown }
    if (!usable(pid)) return { kind: 'broken' }
    if (startedAt === null) return { kind: 'run', pid, startedAt: null }
    const when = typeof startedAt === 'string' ? new Date(startedAt) : null
    if (when === null || Number.isNaN(when.getTime())) return { kind: 'broken' }
    return { kind: 'run', pid, startedAt: when }
  } catch {
    return { kind: 'broken' }
  }
}

export function writeRecord(m: Machine, part: Part, pid: number, startedAt: Date | null): void {
  mkdirSync(m.runDir, { recursive: true })
  writeFileSync(pidFile(m, part), `${JSON.stringify({ pid, startedAt })}\n`)
}

// ── what a part is ───────────────────────────────────────────────────────────

/** How far apart two start times of one process may be: `ps` gives them to the second. */
const START_WINDOW_MS = 2_000

/** The title npm gives itself from its positional arguments, as the bash `./run` started it. */
const NPM_TITLE: Record<Part, string> = {
  server: 'npm run dev',
  web: 'npm run dev',
  runner: 'npm run daemon',
}

/** The launcher's command line on macOS and Ubuntu, whatever Node and checkout it runs from. */
const launcherLine = (part: Part) => new RegExp(String.raw`(^|[\\/ ])run-part\.ts ` + part + '$')

type Described = { command: string; startedAt: Date } | null

/**
 * Whether a process is the part a record names. `./run`'s record: the launcher for that part (its
 * command line on macOS and Ubuntu, `node.exe` on Windows, which names only the program), started
 * within 2 s of the recorded time. A bash record: npm's title for the part, on macOS and Ubuntu.
 */
export function isPartProgram(
  part: Part,
  record: LiveRecord,
  described: Described,
  platform: NodeJS.Platform,
): boolean {
  if (described === null) return false
  if (record.kind === 'bash') return platform !== 'win32' && described.command === NPM_TITLE[part]
  if (record.startedAt === null) return false
  if (Math.abs(described.startedAt.getTime() - record.startedAt.getTime()) > START_WINDOW_MS)
    return false
  return platform === 'win32'
    ? described.command.toLowerCase() === 'node.exe'
    : launcherLine(part).test(described.command)
}

const lookAt = (m: Machine, pid: number): Described =>
  describeProcess(pid, { platform: m.platform, host: m.host })

/** Whether a record names its part, alive now. A bash record on Windows never does. */
function matches(m: Machine, part: Part, record: LiveRecord): boolean {
  if (record.kind === 'bash') {
    if (m.platform === 'win32' || !m.host.kill(-record.pid, 0)) return false
  }
  return isPartProgram(part, record, lookAt(m, record.pid), m.platform)
}

/**
 * Whether a part found running is running still. On macOS and Ubuntu, its group is alive. On
 * Windows, the pid is still the part's program, started when it was: a pid is reused once its
 * process has gone, and `taskkill` would end whatever holds it.
 */
function stillThePart(m: Machine, part: Part, record: LiveRecord): boolean {
  if (m.platform !== 'win32') return m.host.kill(-record.pid, 0)
  return isPartProgram(part, record, lookAt(m, record.pid), m.platform)
}

// ── finding a running board ──────────────────────────────────────────────────

interface PortCheck {
  port: number
  /** The part that listens there. */
  part: Part
  holders: number[] | null
  answers: boolean
}

async function checkPorts(m: Machine): Promise<PortCheck[]> {
  const ports: [number, Part][] = [
    [serverPort(m.env), 'server'],
    [WEB_PORT, 'web'],
  ]
  return Promise.all(
    ports.map(async ([port, part]) => ({
      port,
      part,
      holders: portHolders(port, { platform: m.platform, host: m.host, env: m.env }),
      answers: await m.listening(port),
    })),
  )
}

/**
 * What means a board is running: a pid and how it was found, or a port that answers while the OS
 * names nobody. `recorded` says whether `./run stop` reaches it: a recorded part, or what holds
 * the port of a part found recorded.
 */
export type Sighting =
  { pid: number; how: string[]; recorded: boolean } | { pid: null; port: number; recorded: boolean }

export async function findBoard(m: Machine): Promise<Sighting[]> {
  const byPid = new Map<number, { how: string[]; recorded: boolean }>()
  const add = (pid: number, how: string, recorded: boolean) => {
    const seen = byPid.get(pid) ?? { how: [], recorded: false }
    seen.how.push(how)
    seen.recorded ||= recorded
    byPid.set(pid, seen)
  }
  const found = new Set<Part>()
  for (const part of STOP_ORDER) {
    const record = readRecord(pidFile(m, part))
    if ((record.kind === 'run' || record.kind === 'bash') && matches(m, part, record)) {
      add(record.pid, `recorded ${part}`, true)
      found.add(part)
    }
  }
  const unnamed: Sighting[] = []
  for (const { port, part, holders, answers } of await checkPorts(m)) {
    if (holders !== null && holders.length > 0)
      for (const pid of holders) add(pid, `port ${port}`, found.has(part))
    else if (answers) unnamed.push({ pid: null, port, recorded: found.has(part) })
  }
  const named = [...byPid.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pid, seen]): Sighting => ({ pid, ...seen }))
  return [...named, ...unnamed]
}

/** How the owner ends processes by hand, on this OS. */
const endCommand = (platform: NodeJS.Platform, pids: number[]) =>
  platform === 'win32'
    ? `taskkill /T /F ${pids.map((pid) => `/PID ${pid}`).join(' ')}`
    : `kill ${pids.join(' ')}`

/** Refuses to start beside a running board, naming what was found. Stops nothing it finds. */
export function refusal(m: Machine, sightings: Sighting[]): void {
  if (sightings.length === 0) return
  const { RED, OFF } = m.core
  m.error(`${RED}✗ A board is already running here, or its ports are taken:${OFF}\n`)
  for (const s of sightings) {
    if (s.pid === null) m.error(`  port ${s.port}  (the OS does not say which process holds it)\n`)
    else
      m.error(`  ${s.pid}  (${s.how.join(', ')})\n    ${lookAt(m, s.pid)?.command ?? '(gone)'}\n`)
  }
  const recorded = sightings.some((s) => s.pid !== null && s.recorded)
  const unrecorded = sightings.flatMap((s) => (s.pid !== null && !s.recorded ? [s.pid] : []))
  const free = sightings.flatMap((s) => (s.pid === null && !s.recorded ? [s.port] : []))
  const hints: string[] = []
  if (unrecorded.length === 0 && recorded) hints.push('Stop the running one first:  ./run stop')
  else if (unrecorded.length > 0 && !recorded)
    hints.push(
      `./run stop knows none of these. End them, if you mean to:  ${endCommand(m.platform, unrecorded)}`,
    )
  else if (unrecorded.length > 0)
    hints.push(
      `Run ./run stop, then end the rest, if you mean to:  ${endCommand(m.platform, unrecorded)}`,
    )
  for (const port of free) hints.push(`Free port ${port}, then run this again.`)
  m.core.die('Not starting a second board.', hints.join('\n  '))
}

// ── stopping ─────────────────────────────────────────────────────────────────

/** Waits while `still` holds, up to `ms`; true when it held to the end. */
async function waitWhile(m: Machine, still: () => boolean, ms: number): Promise<boolean> {
  // Each look on Windows starts PowerShell.
  const pollMs = m.platform === 'win32' ? 1_000 : 200
  const deadline = m.now().getTime() + ms
  while (still()) {
    if (m.now().getTime() >= deadline) return true
    await m.sleep(pollMs)
  }
  return false
}

/** How long the runner has to stop by itself once asked, as its claim poll waits at most. */
const RUNNER_WAIT_MS = 30_000

async function endPart(m: Machine, part: Part, record: LiveRecord): Promise<void> {
  const still = () => stillThePart(m, part, record)
  if (part === 'runner') {
    const home = runnerHome(m.env, m.homedir)
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, STOP_REQUEST), '')
    if (!(await waitWhile(m, still, RUNNER_WAIT_MS))) return
  }
  if (!still()) return
  await m.endTree(record.pid, part === 'runner' ? 5_000 : 30_000)
  if (!(await waitWhile(m, still, 5_000))) return
  if (m.platform === 'win32')
    m.core.die(
      `The ${part}'s processes (${record.pid}) outlived taskkill.`,
      `Look:  tasklist /FI "PID eq ${record.pid}"   — .run/${part}.pid is kept.`,
    )
  m.core.die(
    `The ${part}'s processes (group ${record.pid}) outlived SIGKILL.`,
    `Look:  ps -g ${record.pid}   — .run/${part}.pid is kept.`,
  )
}

/** The note `stop` gives on Windows for the bash `./run`'s pid files, which it removed. */
async function noteBashRecords(m: Machine, files: string[]): Promise<void> {
  const one = files.length === 1
  const named = one ? files[0] : `${files.slice(0, -1).join(', ')} and ${files.at(-1) ?? ''}`
  m.core.note(
    `${named} ${one ? 'was' : 'were'} written by the bash ./run: ${one ? 'its number is not a Windows process' : 'their numbers are not Windows processes'}, so nothing was ended for ${one ? 'it' : 'them'}. The board that script started may still be running:`,
  )
  const ports = await checkPorts(m)
  const lines = ports.flatMap(({ port, holders, answers }) => {
    if (holders !== null && holders.length > 0)
      return holders.map((pid) => `port ${port}: ${pid} ${lookAt(m, pid)?.command ?? '(gone)'}`)
    return answers ? [`port ${port}: taken (the OS does not say which process holds it)`] : []
  })
  if (lines.length === 0) lines.push(`nothing holds port ${ports.map((p) => p.port).join(' or ')}`)
  for (const line of lines) m.core.note(line)
  m.core.note('./run did not end it.')
}

/**
 * Stops every recorded part of `parts`, runner first, and removes each pid file once its part is
 * gone. A record that no longer names its part is removed and nothing is ended for it. True when
 * any part was running.
 */
export async function stopBoard(m: Machine, parts: Part[] = STOP_ORDER): Promise<boolean> {
  let stopped = false
  const bashOnWindows: string[] = []
  for (const part of STOP_ORDER.filter((p) => parts.includes(p))) {
    const file = pidFile(m, part)
    const record = readRecord(file)
    if (record.kind === 'missing') continue
    if (record.kind === 'bash' && m.platform === 'win32') bashOnWindows.push(`.run/${part}.pid`)
    else if (record.kind !== 'broken' && matches(m, part, record)) {
      stopped = true
      await endPart(m, part, record)
    }
    rmSync(file, { force: true })
  }
  if (bashOnWindows.length > 0) await noteBashRecords(m, bashOnWindows)
  return stopped
}

// ── logs ─────────────────────────────────────────────────────────────────────

/**
 * Keeps the five earlier logs of a part: `<part>.log.4` becomes `.5`, … `<part>.log` becomes `.1`,
 * the old `.5` is deleted, and a new `<part>.log` holds one line naming the start.
 */
export function rotateLog(dir: string, part: Part, started: string): void {
  const log = join(dir, `${part}.log`)
  rmSync(`${log}.5`, { force: true })
  for (const n of [4, 3, 2, 1])
    if (existsSync(`${log}.${n}`)) renameSync(`${log}.${n}`, `${log}.${n + 1}`)
  if (existsSync(log)) renameSync(log, `${log}.1`)
  writeFileSync(log, `── ./run dev started ${started} ──\n`)
}

// ── starting ─────────────────────────────────────────────────────────────────

const logFile = (m: Machine, part: Part) => join(m.runDir, `${part}.log`)

/**
 * How a part's launcher is started: this Node with `run-part.ts <part>`, detached (out of `./run`'s
 * job on Windows, so it outlives `./run` after `--bg`; leading a group of its own on macOS and
 * Ubuntu) and hidden, its output appended to the open log `fd`.
 */
export function partStart(
  part: string,
  fd: number,
): { file: string; args: string[]; options: SpawnOptions } {
  return {
    file: process.execPath,
    args: [fileURLToPath(new URL('./run-part.ts', import.meta.url)), part],
    options: { detached: true, windowsHide: true, stdio: ['ignore', fd, fd] },
  }
}

/**
 * Starts the parts, server, web, runner, each log rotated first, and records each root with the
 * start time the OS gives for it. A root the OS no longer knows died at its start: its record says
 * so with a null start time, and the start check fails it at once.
 */
export function startBoard(m: Machine, parts: Part[] = START_ORDER): void {
  mkdirSync(m.runDir, { recursive: true })
  for (const part of parts) {
    rotateLog(
      m.runDir,
      part,
      m
        .now()
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z'),
    )
    const pid = m.spawnPart(part, logFile(m, part))
    if (pid === null) continue
    writeRecord(m, part, pid, lookAt(m, pid)?.startedAt ?? null)
  }
}

/**
 * Whether a part started by `startBoard` is running still. On Windows, only whether its pid exists:
 * the loops that ask end nothing on the answer, and the identity check starts PowerShell each time.
 */
function partAlive(m: Machine, part: Part): boolean {
  const record = readRecord(pidFile(m, part))
  if (record.kind !== 'run' || record.startedAt === null) return false
  return m.platform === 'win32' ? isAlive(record.pid, m.host) : stillThePart(m, part, record)
}

async function serverUp(m: Machine): Promise<boolean> {
  const status = await m.get(`http://127.0.0.1:${serverPort(m.env)}/api/health`, 2_000)
  return status !== null && status >= 200 && status < 300
}

async function webUp(m: Machine): Promise<boolean> {
  return (await m.get(`http://127.0.0.1:${WEB_PORT}/`, 2_000)) !== null
}

function runnerUp(m: Machine): boolean {
  try {
    return readFileSync(logFile(m, 'runner'), 'utf8').includes('claiming from')
  } catch {
    return false
  }
}

/** How long the board has to come up. */
const START_CHECK_MS = 60_000

/**
 * Up to 60 s for the server's health, any answer from the web app, and the runner claiming, of
 * those in `parts`. The part whose check failed, at once when its root has gone; null once all
 * are up, or when `cancelled` says so. `onTick` runs on every look.
 */
export async function waitForBoard(
  m: Machine,
  cancelled: () => boolean = () => false,
  onTick: () => void = () => {},
  parts: Part[] = START_ORDER,
): Promise<Part | null> {
  const up: Record<Part, () => Promise<boolean>> = {
    server: () => serverUp(m),
    web: () => webUp(m),
    runner: async () => runnerUp(m),
  }
  /** The first of `parts` that is not up, or null. */
  const down = async (): Promise<Part | null> => {
    for (const part of START_ORDER) if (parts.includes(part) && !(await up[part]())) return part
    return null
  }
  const deadline = m.now().getTime() + START_CHECK_MS
  for (;;) {
    onTick()
    if (cancelled()) return null
    for (const part of STOP_ORDER) if (parts.includes(part) && !partAlive(m, part)) return part
    if ((await down()) === null) return null
    if (m.now().getTime() >= deadline) break
    await m.sleep(500)
  }
  return (await down()) ?? 'runner'
}

const FAILED: Record<Part, string> = {
  server: 'The server did not come up: /api/health did not answer.',
  web: `The web app did not come up on port ${WEB_PORT}.`,
  runner: 'The runner did not come up: it is not claiming.',
}

/** The last `n` lines of a file, each ending in a newline; empty when there is no file. */
function lastLines(file: string, n: number): string {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.length === 0 ? '' : `${lines.slice(-n).join('\n')}\n`
}

/** A start that did not come up stops what it started and shows why. */
export async function failStart(
  m: Machine,
  part: Part,
  parts: Part[] = START_ORDER,
): Promise<never> {
  await stopBoard(m, parts)
  const { RED, DIM, OFF } = m.core
  m.error(`${RED}✗ ${FAILED[part]}${OFF}\n`)
  m.error(`${DIM}  The end of .run/${part}.log:${OFF}\n`)
  m.error(lastLines(logFile(m, part), 20))
  const scenario = parts.includes('server') ? 'dev' : 'runner'
  return m.core.die('Nothing was left running.', `Fix the cause above, then:  ./run ${scenario}`)
}

/** `--bg`: the parts started, and checked to be up. */
export async function background(m: Machine, parts: Part[] = START_ORDER): Promise<void> {
  const whole = parts.includes('server')
  m.core.step(whole ? 'Starting the server, the web app and the runner' : 'Starting the runner')
  startBoard(m, parts)
  const failed = await waitForBoard(m, undefined, undefined, parts)
  if (failed !== null) await failStart(m, failed, parts)
  m.core.ok('Running in the background')
  m.core.note(
    whole
      ? `http://127.0.0.1:${WEB_PORT}   logs: .run/*.log   stop: ./run stop`
      : 'log: .run/runner.log   stop: ./run stop',
  )
}

const PREFIX: Record<Part, string> = { server: '[server]', web: '[web]   ', runner: '[runner]' }

/**
 * Shows what each part's log gains, from its start, each line prefixed with its part. Called on
 * every look; a line still being written waits for its end.
 */
function logFollower(m: Machine): { pump(): void; flush(): void } {
  const read: Record<Part, number> = { server: 0, web: 0, runner: 0 }
  const partial: Record<Part, string> = { server: '', web: '', runner: '' }
  const show = (part: Part, line: string) =>
    m.write(`${m.core.DIM}${PREFIX[part]}${m.core.OFF} ${line}\n`)
  return {
    pump() {
      for (const part of START_ORDER) {
        let text: Buffer
        try {
          text = readFileSync(logFile(m, part))
        } catch {
          continue
        }
        if (text.length <= read[part]) continue
        const lines = (partial[part] + text.subarray(read[part]).toString('utf8')).split('\n')
        read[part] = text.length
        partial[part] = lines.pop() ?? ''
        for (const line of lines) show(part, line)
      }
    },
    flush() {
      this.pump()
      for (const part of START_ORDER) {
        if (partial[part] !== '') show(part, partial[part])
        partial[part] = ''
      }
    },
  }
}

/**
 * The event a machine's `signals` raise when its own output closes under a write, as when the
 * terminal goes or `./run dev | tee` ends: a write that throws EPIPE would end `./run` and leave
 * the board running.
 */
export const OUTPUT_LOST = 'output-lost'

/**
 * What stops a foreground board: Ctrl-C, the terminal or its window closed, or its output lost.
 */
const stopSignals = (platform: NodeJS.Platform) =>
  platform === 'win32'
    ? ['SIGINT', 'SIGBREAK', 'SIGHUP', OUTPUT_LOST]
    : ['SIGINT', 'SIGTERM', 'SIGHUP', OUTPUT_LOST]

/**
 * `dev` in the foreground: the board started and its logs shown until a signal (130) or until
 * every part has exited (0); either way the board is stopped as `stop` does.
 */
export async function foreground(m: Machine, parts: Part[] = START_ORDER): Promise<number> {
  let signalled = false
  const onSignal = () => {
    signalled = true
  }
  const signals = stopSignals(m.platform)
  for (const signal of signals) m.signals.on(signal, onSignal)
  const logs = logFollower(m)
  try {
    startBoard(m, parts)
    const failed = await waitForBoard(m, () => signalled, logs.pump, parts)
    if (!signalled && failed !== null) {
      logs.flush()
      await failStart(m, failed, parts)
    }
    if (!signalled) {
      const whole = parts.includes('server')
      m.core.ok(whole ? `Board on http://127.0.0.1:${WEB_PORT}` : 'The runner is claiming')
      m.core.note(
        whole ? 'Ctrl-C stops the server, the web app and the runner' : 'Ctrl-C stops the runner',
      )
    }
    // A part once seen gone stays gone: its pid may since name another process.
    const running = new Set(parts)
    while (!signalled) {
      for (const part of running) if (!partAlive(m, part)) running.delete(part)
      if (running.size === 0) break
      logs.pump()
      await m.sleep(250)
    }
    logs.pump()
    await stopBoard(m, parts)
    logs.flush()
    return signalled ? 130 : 0
  } finally {
    for (const signal of signals) m.signals.off(signal, onSignal)
  }
}

// ── the scenarios ────────────────────────────────────────────────────────────

const DB_HOST_PORT = 5435
const COMPOSE_DB_URL = `postgres://postgres:postgres@localhost:${DB_HOST_PORT}/board`
const JOURNEYS = 'The browser journeys against the whole product'

/**
 * The project's Claude Code plugins, installed for this directory unless the runner of a run says
 * not to with exactly `1`: its worktree goes, and the registry would keep the entry.
 */
function needPlugins(m: Machine): void {
  if (m.env.CHARTER_SKIP_PLUGINS !== '1') m.core.needPlugins()
}

/** What most scenarios check first. */
function prepare(m: Machine): void {
  m.core.needNode()
  m.core.needDeps()
  needPlugins(m)
  m.core.needHooks()
}

/**
 * `.env`, created from `.env.example` when there is none, with a runner key: the secret both
 * processes read. Generated here rather than left for the owner to invent, because a blank one
 * stops the server at start with a message about a value nobody has been told to choose. A CRLF
 * file keeps its line ends.
 */
export function needLocalEnv(m: Machine): void {
  if (m.core.needEnv()) m.core.note('Created .env from .env.example')
  let text = readFileSync(m.envFile, 'utf8')
  // The one secret each variable holds: hex for the runner's key, base64 of 32 bytes for the key
  // saved tokens are encrypted with, which `loadConfig` accepts.
  const secrets: [string, () => string, boolean][] = [
    ['RUNNER_KEY', () => randomBytes(32).toString('hex'), false],
    ['SECRETS_KEY', () => randomBytes(32).toString('base64'), true],
  ]
  for (const [name, make, addLine] of secrets) {
    const blank = new RegExp(`^${name}=(\\r?)$`, 'm')
    const present = new RegExp(`^${name}=`, 'm')
    if (blank.test(text)) {
      const key = make()
      text = text.replace(blank, (_, cr: string) => `${name}=${key}${cr}`)
    } else if (addLine && !present.test(text)) {
      // No line at all: one is added, in the file's own line ends.
      const eol = text.includes('\r\n') ? '\r\n' : '\n'
      text = `${text}${text === '' || text.endsWith('\n') ? '' : eol}${name}=${make()}${eol}`
    } else continue
    writeFileSync(m.envFile, text)
    m.core.note(`Generated ${name} in .env`)
  }
  m.core.loadEnvFile()
}

/** The variables the app now holds, and where each setting went. */
const MOVED_VARIABLES: readonly { name: string; place: string }[] = [
  { name: 'TEST_TIMEOUT_MS', place: "the project's Settings page (Command timeout)" },
  { name: 'RESUME_AT_RESET', place: "the board's Settings page" },
  { name: 'CONTEXT_CEILING_TOKENS', place: "the board's Settings page" },
  { name: 'BOARD_PROJECT_KEY', place: "the board's Settings page" },
  {
    name: 'CLAUDE_ALLOW_UNTESTED',
    place: "the board's Settings page, and on a hosted board the Runners page",
  },
]

/** One line for each moved variable still set: it is ignored, and the line says where it went. */
function noticeMovedVariables(m: Machine): void {
  for (const { name, place } of MOVED_VARIABLES)
    if (m.env[name]?.trim()) m.core.note(`${name} is ignored; its setting is now on ${place}`)
}

/** The environment with `DATABASE_URL` defaulted to the compose database. */
const withDatabase = (m: Machine): NodeJS.ProcessEnv => ({
  ...m.env,
  DATABASE_URL: m.env.DATABASE_URL || COMPOSE_DB_URL,
})

/**
 * Asks, inside the `db` container, whether PostgreSQL is ready. Over TCP: while the image
 * initialises an empty volume, its temporary server answers on the Unix socket only.
 */
export const DB_READY_COMMAND: readonly string[] = [
  'pg_isready',
  '-h',
  '127.0.0.1',
  '-U',
  'postgres',
  '-d',
  'board',
]

async function startDb(m: Machine): Promise<number> {
  m.core.needDocker()
  m.core.step(`Starting PostgreSQL on port ${DB_HOST_PORT}`)
  const status = m.core.run('docker', ['compose', 'up', '-d', 'db'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  if (status !== 0) return status
  const ready = ['compose', 'exec', '-T', 'db', ...DB_READY_COMMAND]
  let waited = 0
  while (m.core.ask('docker', ready, { stdio: 'ignore' })?.status !== 0) {
    await m.sleep(1_000)
    waited += 1
    if (waited > 60)
      m.core.die(
        'PostgreSQL did not become ready within a minute.',
        'Check:  docker compose logs db',
      )
  }
  m.core.ok('PostgreSQL ready')
  return 0
}

function runMigrations(m: Machine): number {
  m.core.step('Applying migrations')
  return m.core.run('npm', ['run', '--silent', '--workspace', 'server', 'migrate'], {
    env: withDatabase(m),
  })
}

async function dev(m: Machine, args: string[]): Promise<number> {
  prepare(m)
  needLocalEnv(m)
  noticeMovedVariables(m)
  refusal(m, await findBoard(m))
  let status = await startDb(m)
  if (status !== 0) return status
  status = runMigrations(m)
  if (status !== 0) return status
  m.env.DATABASE_URL ||= COMPOSE_DB_URL
  if (args[0] === '--bg') {
    await background(m)
    return 0
  }
  return foreground(m)
}

/**
 * The runner alone, serving a board elsewhere: no database, server, web app or Docker. Its key is
 * the one the board showed, so a blank one is never filled in here.
 */
async function runnerOnly(m: Machine, args: string[]): Promise<number> {
  prepare(m)
  if (!m.env.RUNNER_KEY?.trim())
    m.core.die(
      'RUNNER_KEY is blank.',
      'Set it to the key the board’s Runners page showed, then:  ./run runner',
    )
  noticeMovedVariables(m)
  const record = readRecord(pidFile(m, 'runner'))
  if ((record.kind === 'run' || record.kind === 'bash') && matches(m, 'runner', record))
    m.core.die('A runner is already running here.', 'Stop it first:  ./run stop')
  if (args[0] === '--bg') {
    await background(m, ['runner'])
    return 0
  }
  return foreground(m, ['runner'])
}

async function stop(m: Machine): Promise<number> {
  if (await stopBoard(m)) m.core.ok('Stopped')
  else m.core.note('Nothing was running in the background')
  return 0
}

/** A step of the checks, by the key the path map names it with. */
type StepKey =
  | 'types_root'
  | 'types_platform'
  | 'types_server'
  | 'types_runner'
  | 'types_web'
  | 'lint'
  | 'formatting'
  | 'suite_root'
  | 'suite_platform'
  | 'suite_server'
  | 'suite_runner'
  | 'suite_web'
  | 'journeys'

/** How many lines of a failed step's output its entry in the Failed steps block keeps. */
const TAIL_LINES = 30

/**
 * The steps of one outermost `test`, `check` or `check:all`: each runs whatever the earlier ones
 * returned, a failure is recorded with its code and the end of its output, and the scenario that
 * began them prints one `Failed steps:` block at the end and returns the first failure's code.
 * `wanted` is every step, or those the paths changed since `passedAt` reach.
 */
interface Steps {
  failed: { name: string; code: number; tail: string[] }[]
  wanted: Set<StepKey> | 'all'
  passedAt: string
}

/**
 * The steps a changed path reaches, or null when the path is outside the map. The first rule that
 * matches decides. A stale map costs time, never a missed failure: whatever it does not name runs
 * every step.
 */
export function pathSteps(path: string): StepKey[] | null {
  if (path.startsWith('docs/') || (!path.includes('/') && path.endsWith('.md')))
    return ['formatting']
  const under = (dirs: string[]) => dirs.some((dir) => path.startsWith(dir))
  let keys: StepKey[]
  let journeys = true
  if (path.startsWith('platform/')) {
    // ./run's logic, server and runner import the platform workspace.
    keys = [
      'types_root',
      'suite_root',
      'types_platform',
      'suite_platform',
      'types_server',
      'suite_server',
      'types_runner',
      'suite_runner',
      'formatting',
    ]
    journeys = !under(['platform/tests/'])
  } else if (path.startsWith('server/')) {
    keys = ['types_server', 'suite_server', 'types_runner', 'suite_runner', 'formatting']
    journeys = !under(['server/tests/unit/', 'server/tests/integration/'])
  } else if (path.startsWith('runner/')) {
    keys = ['types_runner', 'suite_runner', 'formatting']
    journeys = !under(['runner/tests/unit/', 'runner/tests/integration/'])
  } else if (path.startsWith('web/')) {
    keys = ['types_web', 'lint', 'suite_web', 'formatting']
    journeys = !under(['web/tests/'])
  } else if (under(['scripts/', 'tests/unit/', 'tests/integration/'])) {
    // ./run's logic and its tests, the root package's own.
    keys = ['types_root', 'suite_root', 'formatting']
    journeys = path.startsWith('scripts/')
  } else if (path.startsWith('tests/ui/') || path === 'playwright.config.ts') {
    keys = ['journeys', 'formatting']
    journeys = false
  } else return null
  return journeys ? [...keys, 'journeys'] : keys
}

/**
 * Which steps run. With `BOARD_TESTS_PASSED_AT` unset or empty, every one, and nothing is printed;
 * otherwise one `Checking …` line, and every doubt (an unknown commit, a path outside the map)
 * runs everything.
 */
function chooseSteps(m: Machine): Steps {
  const steps: Steps = { failed: [], wanted: 'all', passedAt: '' }
  const sha = m.env.BOARD_TESTS_PASSED_AT?.trim() ?? ''
  if (sha === '') return steps
  steps.passedAt = sha
  if (m.core.ask('git', ['cat-file', '-e', `${sha}^{commit}`])?.status !== 0) {
    m.write(`Checking everything: commit ${sha} is not in this repository\n`)
    return steps
  }
  const diff = m.core.ask('git', ['diff', '--name-only', '--no-renames', sha, 'HEAD'])
  if (diff === null || diff.status !== 0) {
    m.write(`Checking everything: the paths changed since ${sha} could not be listed\n`)
    return steps
  }
  const chosen = new Set<StepKey>()
  for (const path of diff.stdout.split(/\r?\n/).filter((p) => p !== '')) {
    const keys = pathSteps(path)
    if (keys === null) {
      m.write(`Checking everything: ${path} is outside the path map\n`)
      return steps
    }
    for (const key of keys) chosen.add(key)
  }
  steps.wanted = chosen
  m.write(`Checking only what changed since ${sha}\n`)
  return steps
}

const wanted = (steps: Steps, key: StepKey) => steps.wanted === 'all' || steps.wanted.has(key)

/** Runs a step, or says it is unchanged since the passing commit. `line` is its own `→` line. */
async function gated(
  m: Machine,
  steps: Steps,
  key: StepKey,
  line: boolean,
  name: string,
  command: string,
  args: string[],
  options: { cwd?: string } = {},
): Promise<void> {
  if (!wanted(steps, key)) {
    m.write(`${name}: unchanged since ${steps.passedAt}, passed there\n`)
    return
  }
  if (line) m.core.step(name)
  const { status, tail } = await m.runStep(command, args, options)
  if (status !== 0) steps.failed.push({ name, code: status, tail: tail.slice(-TAIL_LINES) })
}

/** The block a scenario that began the steps ends with, and its code: the first failure's. */
function finishSteps(m: Machine, steps: Steps): number {
  if (steps.failed.length === 0) return 0
  m.write('\nFailed steps:\n')
  for (const failure of steps.failed) {
    m.write(`- ${failure.name}: exit ${failure.code}\n`)
    for (const line of failure.tail) m.write(`${line}\n`)
  }
  return steps.failed[0]?.code ?? 1
}

/**
 * The checks' database: a container, so Docker, unless `TEST_DATABASE_URL` names a PostgreSQL
 * server the suites make their databases on (CI's Windows and macOS runners, which have no Linux
 * containers). A blank value counts as unset, as the suites' helper reads it.
 */
function needDatabase(m: Machine): void {
  if (!m.env.TEST_DATABASE_URL?.trim()) m.core.needDocker()
}

/**
 * Each suite and its command: the root's through vitest itself, since the root's own `npm test` is
 * `./run check:all`; each workspace's through its `test` script.
 */
const SUITES: [StepKey, string, string, string[]][] = [
  ['suite_root', 'Root suite', 'npx', ['vitest', 'run']],
  ['suite_platform', 'Platform suite', 'npm', ['run', '--workspace', 'platform', 'test']],
  ['suite_server', 'Server suite', 'npm', ['run', '--workspace', 'server', 'test']],
  ['suite_runner', 'Runner suite', 'npm', ['run', '--workspace', 'runner', 'test']],
  ['suite_web', 'Web suite', 'npm', ['run', '--workspace', 'web', 'test']],
]

/** The five suites. Called from `check`, it runs under that scenario's steps. */
async function test(m: Machine, outer?: Steps): Promise<number> {
  if (outer === undefined) {
    prepare(m)
    needDatabase(m)
  }
  const steps = outer ?? chooseSteps(m)
  for (const [key, title, command, args] of SUITES)
    await gated(m, steps, key, true, title, command, args)
  return outer === undefined ? finishSteps(m, steps) : 0
}

/**
 * What a scenario that runs the journeys checks first. Chromium comes before the plugins and hooks
 * checks, after the dependencies that bring Playwright.
 */
function prepareJourneys(m: Machine): void {
  m.core.needNode()
  m.core.needDeps()
  needDatabase(m)
  needChromium(m)
  needPlugins(m)
  m.core.needHooks()
}

function testUi(m: Machine): number {
  prepareJourneys(m)
  m.core.step(JOURNEYS)
  return m.core.run('npx', ['playwright', 'test'])
}

/** Each type check, by the name its step carries and its directory: the root's is the checkout. */
const TYPES: [StepKey, string, string | undefined][] = [
  ['types_root', 'root', undefined],
  ['types_platform', 'platform', 'platform'],
  ['types_server', 'server', 'server'],
  ['types_runner', 'runner', 'runner'],
  ['types_web', 'web', 'web'],
]

/**
 * Types, Lint, Formatting and the suites, each run whatever the earlier ones returned. A group's
 * header (`→ Types`, `→ Tests`) prints only when a step under it runs. Called from `check:all`,
 * it runs under that scenario's steps.
 */
async function check(m: Machine, outer?: Steps): Promise<number> {
  if (outer === undefined) {
    prepare(m)
    needDatabase(m)
  }
  const steps = outer ?? chooseSteps(m)
  if (TYPES.some(([key]) => wanted(steps, key))) m.core.step('Types')
  for (const [key, name, cwd] of TYPES)
    await gated(
      m,
      steps,
      key,
      false,
      `Types (${name})`,
      'npx',
      ['tsc', '--noEmit'],
      cwd === undefined ? {} : { cwd },
    )
  await gated(m, steps, 'lint', true, 'Lint', 'npx', ['oxlint', '--deny-warnings'], {
    cwd: 'web',
  })
  await gated(m, steps, 'formatting', true, 'Formatting', 'npx', ['prettier', '--check', '.'])
  if (SUITES.some(([key]) => wanted(steps, key))) m.core.step('Tests')
  await test(m, steps)
  if (steps.failed.length === 0) m.core.ok('Everything is clean')
  return outer === undefined ? finishSteps(m, steps) : 0
}

/** The journeys launch Chromium: without it they all fail, long after the checks have run. */
function needChromium(m: Machine): void {
  const probe =
    "import('@playwright/test').then(async ({ chromium }) => { await (await chromium.launch()).close() })"
  if (m.runNode(['-e', probe]) !== 0)
    m.core.die('Chromium cannot start.', 'Install it:  npx playwright install chromium')
}

/**
 * `check`, then the browser journeys with one retry whatever check returned, then the flaky
 * journeys. The flaky block is printed only once the journeys ran: Playwright empties
 * test-results/ when it starts, so before then the report is the previous run's. The `Failed
 * steps:` block is last, and the exit code is the first failed step's.
 */
async function checkAll(m: Machine): Promise<number> {
  prepareJourneys(m)
  const steps = chooseSteps(m)
  await check(m, steps)
  await gated(m, steps, 'journeys', true, JOURNEYS, 'npx', ['playwright', 'test', '--retries=1'])
  if (wanted(steps, 'journeys')) m.core.run('npx', ['tsx', 'runner/scripts/flaky-journeys.ts'])
  return finishSteps(m, steps)
}

async function migrate(m: Machine): Promise<number> {
  prepare(m)
  needLocalEnv(m)
  let status = await startDb(m)
  if (status === 0) status = runMigrations(m)
  if (status === 0) m.core.ok('Migrations applied')
  return status
}

async function priceSet(m: Machine, args: string[]): Promise<number> {
  return serverScript(m, 'set-price', args)
}

/** Runs a script of the server workspace on the migrated local database. */
async function serverScript(m: Machine, script: string, args: string[]): Promise<number> {
  prepare(m)
  needLocalEnv(m)
  let status = await startDb(m)
  if (status === 0) status = runMigrations(m)
  if (status !== 0) return status
  return m.core.run('npx', ['tsx', `scripts/${script}.ts`, ...args], {
    cwd: 'server',
    env: withDatabase(m),
  })
}

/**
 * Real claude, real gh, real tokens — never part of `check`. The target is a throwaway GitHub
 * repository the owner created for this, cloned locally, with `main` pushed.
 */
async function smoke(m: Machine, args: string[]): Promise<number> {
  prepare(m)
  needLocalEnv(m)
  if (!m.env.SMOKE_REPO_PATH || !m.env.SMOKE_GITHUB_REPO)
    m.core.die(
      'SMOKE_REPO_PATH and SMOKE_GITHUB_REPO are not set.',
      'Create a throwaway GitHub repository, clone it, and set both in .env — see the README.',
    )
  if (m.core.findProgram('claude') === null)
    m.core.die('claude is not on PATH.', 'Install Claude Code and sign in.')
  if (m.core.findProgram('gh') === null)
    m.core.die('gh is not on PATH.', 'Install the GitHub CLI and run: gh auth login')
  const status = await m.get(`${m.env.BOARD_URL || 'http://127.0.0.1:4100'}/api/health`, 3_000)
  if (status === null || status < 200 || status >= 300)
    m.core.die('The board is not answering.', 'Start it first:  ./run dev --bg')
  m.core.note('This spends real tokens — a few cents to a dollar — and opens a pull request.')
  return m.core.run('npx', ['tsx', 'runner/scripts/smoke.ts', ...args])
}

function usage(m: Machine): number {
  const { BOLD, OFF } = m.core
  m.write(`${BOLD}./run <scenario>${OFF}

  ${BOLD}dev${OFF}        [--bg]  PostgreSQL, migrations, the server, the web app and the runner;
             refuses while a board runs, and reports success once all three are up
  ${BOLD}runner${OFF}     [--bg]  the runner alone, for a board hosted elsewhere: BOARD_URL and RUNNER_KEY
  ${BOLD}stop${OFF}       stop what dev started, runner first, up to 30 s for each part
  ${BOLD}test${OFF}       every workspace's suite
  ${BOLD}test:ui${OFF}    the browser journeys, with a fake claude
  ${BOLD}check${OFF}      types, lint, formatting and the suites
  ${BOLD}check:all${OFF}  check, then the browser journeys (one retry each) and the flaky ones they list
  ${BOLD}migrate${OFF}    apply migrations to the local database
  ${BOLD}smoke${OFF}      one real task against a throwaway repository (spends tokens); --draft: drafted spec
  ${BOLD}price:set${OFF}  record a model's price: <model> <input> <output> <cache_read> <cache_write 1h> <cache_write_5m> [from]
  ${BOLD}settings:set${OFF} set a board-wide value: resume-at-reset <true|false>, context-ceiling-tokens <n>, board-project <key|none>
  ${BOLD}user:add${OFF}   make an account with a one-time password: <email>
  ${BOLD}user:reset${OFF} give an account a new one-time password and end its sessions: <email>
  ${BOLD}project:hand-over${OFF} make a user the owner of projects: <email> [key...]
`)
  return 0
}

/** `./run <scenario> [args]`: the scenario's exit code. */
export async function main(argv: string[], m: Machine): Promise<number> {
  const [scenario = '', ...args] = argv
  switch (scenario) {
    case 'dev':
      return dev(m, args)
    case 'runner':
      return runnerOnly(m, args)
    case 'stop':
      return stop(m)
    case 'test':
      return test(m)
    case 'test:ui':
      return testUi(m)
    case 'check':
      return check(m)
    case 'check:all':
      return checkAll(m)
    case 'migrate':
      return migrate(m)
    case 'price:set':
      return priceSet(m, args)
    case 'settings:set':
      return serverScript(m, 'settings-set', args)
    case 'user:add':
      return serverScript(m, 'user-add', args)
    case 'user:reset':
      return serverScript(m, 'user-reset', args)
    case 'project:hand-over':
      return serverScript(m, 'project-hand-over', args)
    case 'smoke':
      return smoke(m, args)
    case '':
    case '-h':
    case '--help':
      return usage(m)
    default:
      return m.core.die(
        `Unknown scenario: ${scenario}`,
        'Run ./run with no arguments to see the list.',
      )
  }
}

// ── this machine ─────────────────────────────────────────────────────────────

/** Whether something accepts a connection on `host`:`port` within `timeoutMs`. */
function accepts(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port })
    const end = (answer: boolean) => {
      socket.destroy()
      done(answer)
    }
    socket.setTimeout(timeoutMs, () => end(false))
    socket.once('connect', () => end(true))
    socket.once('error', () => end(false))
  })
}

/**
 * A step's program on this machine: started as the core starts it, its output written to the
 * terminal as it comes and its last ${TAIL_LINES} lines kept for the Failed steps block. Piped rather
 * than inherited, so a tool that colours only a terminal prints plain text.
 */
function runStep(
  core: Core,
  name: string,
  args: string[],
  options: { cwd?: string } = {},
): Promise<{ status: number; tail: string[] }> {
  let start
  try {
    start = core.startOf(name, args)
  } catch (error) {
    const line = (error as Error).message
    process.stderr.write(`${line}\n`)
    return Promise.resolve({ status: 127, tail: [line] })
  }
  if (start === null) {
    const line = `${name} is not on PATH.`
    process.stderr.write(`${line}\n`)
    return Promise.resolve({ status: 127, tail: [line] })
  }
  const lines: string[] = []
  let partial = ''
  const keep = (chunk: Buffer) => {
    const text = partial + chunk.toString('utf8')
    const parts = text.split(/\r?\n/)
    partial = parts.pop() ?? ''
    lines.push(...parts)
    if (lines.length > TAIL_LINES) lines.splice(0, lines.length - TAIL_LINES)
  }
  return new Promise((resolve) => {
    const child = spawn(start.file, start.args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      stdio: ['inherit', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: start.viaCmd,
    })
    child.stdout.on('data', (chunk: Buffer) => {
      process.stdout.write(chunk)
      keep(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk)
      keep(chunk)
    })
    const done = (status: number) => {
      if (partial !== '') lines.push(partial)
      resolve({ status, tail: lines.slice(-TAIL_LINES) })
    }
    child.on('error', (error) => {
      lines.push(`${name} could not be started: ${error.message}`)
      done(127)
    })
    child.on('close', (code) => done(code ?? 1))
  })
}

/**
 * This machine. Its `signals` hook a signal into the process only once something listens for it,
 * so a scenario that does not, such as `check`, still ends at a Ctrl-C. `OUTPUT_LOST` is hooked
 * the same way, to an error on stdout or stderr, which then stays handled: what is written after
 * is dropped rather than thrown.
 */
export function nodeMachine(core: Core): Machine {
  const signals = new EventEmitter()
  const hooked = new Set<string>()
  signals.on('newListener', (name: string) => {
    if (hooked.has(name)) return
    hooked.add(name)
    if (name === OUTPUT_LOST) {
      const lost = () => signals.emit(OUTPUT_LOST)
      process.stdout.on('error', lost)
      process.stderr.on('error', lost)
    } else process.on(name as NodeJS.Signals, () => signals.emit(name))
  })
  const platform = process.platform
  return {
    core,
    platform,
    env: process.env,
    homedir: homedir(),
    runDir: '.run',
    envFile: '.env',
    host: nodeHost,
    runNode: (args) =>
      spawnSync(process.execPath, args, { stdio: 'ignore', windowsHide: true }).status,
    spawnPart: (part, file) => {
      const fd = openSync(file, 'a')
      try {
        const start = partStart(part, fd)
        const child = spawn(start.file, start.args, start.options)
        child.on('error', () => {})
        child.unref()
        return child.pid ?? null
      } finally {
        closeSync(fd)
      }
    },
    endTree: (pid, graceMs) => endTree(pid, { platform, host: nodeHost, graceMs }),
    get: async (url, timeoutMs) => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
        await response.body?.cancel()
        return response.status
      } catch {
        return null
      }
    },
    listening: async (port) =>
      (await accepts('127.0.0.1', port, 1_000)) || (await accepts('::1', port, 1_000)),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => new Date(),
    signals,
    write: (text) => void process.stdout.write(text),
    error: (text) => void process.stderr.write(text),
    runStep: (name, args, options) => runStep(core, name, args, options),
  }
}
