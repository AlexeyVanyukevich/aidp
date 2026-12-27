// What the server and the runner both need to know about the OS they run on: how a program and a
// project's shell are found, how paths are spelled, compared and made canonical, and how a
// process is described and ended.
//
// One file with no relative imports, in syntax Node's type stripping can erase: every loader the
// repository uses — tsx, vitest, tsc, and plain Node following the workspace link — takes it as
// it is.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join, posix, win32 } from 'node:path'

/** A refusal of the start configuration: a daemon reports it in one line and exits 1. */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigurationError'
  }
}

/** Whose `PATH` was searched, as a refusal names it: "the runner's PATH", "the server's PATH". */
export type Whose = string

function refuse(name: string, value: string, reason: string, whose: Whose): never {
  throw new ConfigurationError(
    `${name}=${value}: ${reason}; use an absolute path to an executable, or a bare name found on the ${whose}'s PATH`,
  )
}

/** Why `file` is not an executable regular file, or `null` when it is one. */
function problem(file: string): 'does not exist' | 'not a regular file' | 'not executable' | null {
  let stats
  try {
    stats = statSync(file)
  } catch {
    return 'does not exist'
  }
  if (!stats.isFile()) return 'not a regular file'
  try {
    accessSync(file, constants.X_OK)
  } catch {
    return 'not executable'
  }
  return null
}

/**
 * Accepts `value` when it is an absolute path to an executable file, or a bare name that an
 * absolute `PATH` entry holds as one, and returns the path found. Never runs it; empty and
 * relative entries are skipped. These are the rules on macOS and Ubuntu.
 */
export function checkExecutable(
  name: string,
  value: string,
  path: string | undefined,
  whose: Whose = 'runner',
): string {
  return lookUpPosix(name, value, path, whose, 'refuse')
}

/**
 * What a bare name nowhere on PATH gives: a refusal, or null for a program the caller can do
 * without. A null lookup passes over a file of that name that cannot be executed, as a shell does,
 * but when no later one can, it refuses rather than give null: the owner installed something, and
 * it does not work.
 */
type Missing = 'refuse' | 'null'

function lookUpPosix(
  name: string,
  value: string,
  path: string | undefined,
  whose: Whose,
  missing: 'refuse',
): string
function lookUpPosix(
  name: string,
  value: string,
  path: string | undefined,
  whose: Whose,
  missing: Missing,
): string | null
function lookUpPosix(
  name: string,
  value: string,
  path: string | undefined,
  whose: Whose,
  missing: Missing,
): string | null {
  if (value.includes('/')) {
    if (!isAbsolute(value)) refuse(name, value, 'relative path', whose)
    const why = problem(value)
    if (why !== null) refuse(name, value, why, whose)
    return value
  }
  let unusable: string | undefined
  for (const entry of (path ?? '').split(':')) {
    if (entry === '' || !isAbsolute(entry)) continue
    const candidate = join(entry, value)
    const why = problem(candidate)
    if (why === null) return candidate
    if (why === 'not executable') unusable ??= candidate
  }
  if (missing === 'null') {
    if (unusable !== undefined) refuse(name, value, `${unusable} is not executable`, whose)
    return null
  }
  refuse(name, value, `not found on the ${whose}'s PATH`, whose)
}

export type FileKind = 'file' | 'directory'

/** What is at a path on this machine, or null when nothing is. */
export function realStat(file: string): FileKind | null {
  try {
    return statSync(file).isFile() ? 'file' : 'directory'
  } catch {
    return null
  }
}

/** An environment variable by name, whatever its case: Windows spells `PATH` as `Path`. */
export function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const found = Object.keys(env).find((k) => k.toUpperCase() === key)
  return found === undefined ? undefined : env[found]
}

const STARTABLE = new Set(['.exe', '.com'])
const SHIMS = new Set(['.cmd', '.bat'])

/** Where each variable's `.exe` comes from, for the refusal of a shim. */
const INSTALLERS: Record<string, string> = {
  CLAUDE_BIN: "Claude Code's native installer gives claude.exe",
  GH_BIN: "the GitHub CLI's installer gives gh.exe",
}

/** An absolute Windows path with its drive or UNC share, not one relative to a drive or root. */
const windowsAbsolute = (value: string) => /^([a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(value)

function startable(name: string, value: string, file: string, whose: Whose): string {
  const extension = win32.extname(file).toLowerCase()
  if (STARTABLE.has(extension)) return file
  if (SHIMS.has(extension)) {
    const installer = INSTALLERS[name]
    refuse(
      name,
      value,
      `${file} is a ${extension} shim, which Node cannot start without a shell; point ${name} at an .exe${installer === undefined ? '' : ` (${installer})`}`,
      whose,
    )
  }
  refuse(name, value, `${file} is not an .exe`, whose)
}

/**
 * Windows' rules: an absolute path to an `.exe` or `.com`, with either separator, or a bare name
 * looked up in each absolute `;` entry of `PATH`, trying the name as given when it already carries
 * a `PATHEXT` extension and then each extension in `PATHEXT`'s order. The first file found is the
 * answer, and a `.cmd` or `.bat` is refused rather than run through a shell.
 */
function resolveOnWindows(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv,
  stat: (file: string) => FileKind | null,
  whose: Whose,
  missing: 'refuse',
): string
function resolveOnWindows(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv,
  stat: (file: string) => FileKind | null,
  whose: Whose,
  missing: Missing,
): string | null
function resolveOnWindows(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv,
  stat: (file: string) => FileKind | null,
  whose: Whose,
  missing: Missing,
): string | null {
  if (/[\\/]/.test(value) || /^[a-z]:/i.test(value)) {
    if (!windowsAbsolute(value)) refuse(name, value, 'relative path', whose)
    const file = win32.normalize(value)
    const kind = stat(file)
    if (kind === null) refuse(name, value, 'does not exist', whose)
    if (kind !== 'file') refuse(name, value, 'not a regular file', whose)
    return startable(name, value, file, whose)
  }
  const extensions = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter((extension) => extension !== '')
  const own = win32.extname(value).toLowerCase()
  const names = [
    ...(extensions.some((extension) => extension.toLowerCase() === own) ? [value] : []),
    ...extensions.map((extension) => `${value}${extension.toLowerCase()}`),
  ]
  for (const entry of (envValue(env, 'PATH') ?? '').split(';')) {
    if (entry === '' || !windowsAbsolute(entry)) continue
    for (const candidate of names) {
      const file = win32.join(entry, candidate)
      if (stat(file) === 'file') return startable(name, value, file, whose)
    }
  }
  if (missing === 'null') return null
  refuse(name, value, `not found on the ${whose}'s PATH`, whose)
}

/** The absolute path of the program `value` names, by the rules of the platform it runs on. */
export function resolveExecutable(
  name: string,
  value: string,
  options: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    stat?: (file: string) => FileKind | null
    /** Whose `PATH` a refusal names; the runner's when not given. */
    whose?: Whose
  },
): string {
  const whose = options.whose ?? 'runner'
  if (options.platform === 'win32')
    return resolveOnWindows(name, value, options.env, options.stat ?? realStat, whose, 'refuse')
  return lookUpPosix(name, value, envValue(options.env, 'PATH'), whose, 'refuse')
}

/**
 * `resolveExecutable` for a program the caller can do without: a bare name found nowhere on PATH
 * is null. Every other refusal stands, a shim or a file that cannot be started included.
 */
export function findExecutable(
  name: string,
  value: string,
  options: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    stat?: (file: string) => FileKind | null
    whose?: Whose
  },
): string | null {
  const whose = options.whose ?? 'runner'
  if (options.platform === 'win32')
    return resolveOnWindows(name, value, options.env, options.stat ?? realStat, whose, 'null')
  return lookUpPosix(name, value, envValue(options.env, 'PATH'), whose, 'null')
}

export interface Where {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  stat?: (file: string) => FileKind | null
  /** Whose `PATH` a refusal names; the runner's when not given. */
  whose?: Whose
}

const HOW =
  "install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe; Claude Code's Bash tool needs it too"

/** The Git for Windows directory a `git.exe` belongs to, whichever of its `bin` folders it is in. */
function gitRoot(git: string): string {
  const dir = win32.dirname(git)
  const parent = win32.dirname(dir)
  if (
    win32.basename(dir).toLowerCase() === 'bin' &&
    win32.basename(parent).toLowerCase() === 'mingw64'
  )
    return win32.dirname(parent)
  return parent
}

/**
 * Git for Windows' bash, which runs a project's setup and test commands on Windows: the file
 * `CLAUDE_CODE_GIT_BASH_PATH` names when it is set (as Claude Code itself reads it), otherwise the
 * `bin\bash.exe` of the Git for Windows the `git` on `PATH` belongs to. Refused, as a
 * configuration error, when it cannot be found: a set variable is never quietly replaced.
 */
export function gitBashPath(where: Where): string {
  const stat = where.stat ?? realStat
  const whose = where.whose ?? 'runner'
  const named = envValue(where.env, 'CLAUDE_CODE_GIT_BASH_PATH')?.trim()
  if (named !== undefined && named !== '') {
    if (stat(named) !== 'file')
      throw new ConfigurationError(
        `CLAUDE_CODE_GIT_BASH_PATH=${named}: does not exist; set it to Git for Windows' bash.exe, or unset it so the ${whose} finds the bash beside git`,
      )
    return win32.normalize(named)
  }
  let git: string
  try {
    git = resolveExecutable('git', 'git', { platform: 'win32', env: where.env, stat, whose })
  } catch {
    throw new ConfigurationError(
      `no Git for Windows bash: git is not on the ${whose}'s PATH; ${HOW}`,
    )
  }
  const bash = win32.join(gitRoot(git), 'bin', 'bash.exe')
  if (stat(bash) !== 'file')
    throw new ConfigurationError(
      `no Git for Windows bash: ${bash} does not exist beside ${git}; ${HOW}`,
    )
  return bash
}

/**
 * The shell a project's setup and test commands run in, as `<shell> -c <command>`: `sh` on macOS
 * and Ubuntu, Git for Windows' bash on Windows. There is no `sh` fallback on Windows.
 */
export function projectShell(where: Where): string {
  return where.platform === 'win32' ? gitBashPath(where) : 'sh'
}

// ── Paths ───────────────────────────────────────────────────────────────────
//
// Windows and macOS (APFS by default) have case-insensitive disks, Windows has 8.3 short names,
// and an agent's Bash on Windows runs in Git Bash, which spells `D:\repos\x` as `/d/repos/x`.
// These rules let every part of the board say "the same path" and "inside it" the same way, on
// the platform it is told, whatever the OS it runs on.

/** Whether paths on this platform are compared ignoring case: Windows and macOS. */
export function foldsCase(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/** The platform's own path rules. */
export function pathOf(platform: NodeJS.Platform): typeof win32 {
  return platform === 'win32' ? win32 : posix
}

/**
 * A path as Windows reads it when Git Bash wrote it: `/d/…` is `D:\…` and every `/` a `\`.
 * Unchanged on every other platform.
 */
export function fromGitBash(raw: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return raw
  const drive = /^\/([a-zA-Z])(?=\/|$)/.exec(raw)
  const translated =
    drive === null
      ? raw
      : `${(drive[1] ?? '').toUpperCase()}:\\${raw.slice(drive[0].length).replace(/^\//, '')}`
  return translated.replaceAll('/', '\\')
}

/** A path normalised, with no trailing separator unless it is a root. */
export function trimPath(path: string, platform: NodeJS.Platform): string {
  return trimmed(path, platform)
}

function trimmed(path: string, platform: NodeJS.Platform): string {
  const p = pathOf(platform)
  const normal = p.normalize(path)
  return normal.length > p.parse(normal).root.length ? normal.replace(/[\\/]+$/, '') : normal
}

/**
 * An agent's path made absolute: Git Bash's spelling read first, then resolved against `cwd` by
 * the platform's rules. On Windows a path rooted without a drive takes `cwd`'s drive.
 */
export function absolutePath(raw: string, cwd: string, platform: NodeJS.Platform): string {
  const p = pathOf(platform)
  let path = fromGitBash(raw, platform)
  if (platform === 'win32' && /^[\\/](?![\\/])/.test(path))
    path = `${p.parse(cwd).root}${path.slice(1)}`
  return trimmed(p.isAbsolute(path) ? p.resolve(path) : p.resolve(cwd, path), platform)
}

/** The form two paths are compared in: trimmed, and in one case where the platform ignores it. */
function compared(path: string, platform: NodeJS.Platform): string {
  const t = trimmed(path, platform)
  return foldsCase(platform) ? t.toLowerCase() : t
}

/** Whether two paths name the same place, by the platform's rules. */
export function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return compared(a, platform) === compared(b, platform)
}

/** Whether `path` is `base` or lies below it, segment by segment, by the platform's rules. */
export function isInside(base: string, path: string, platform: NodeJS.Platform): boolean {
  const b = compared(base, platform)
  const p = compared(path, platform)
  const sep = pathOf(platform).sep
  return p === b || p.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)
}

/**
 * `path` relative to `base`, with `/` between segments and in `path`'s own case, or null when it
 * is not inside `base`. `''` for the base itself.
 */
export function relativeInside(
  base: string,
  path: string,
  platform: NodeJS.Platform,
): string | null {
  if (!isInside(base, path, platform)) return null
  const rest = trimmed(path, platform).slice(trimmed(base, platform).length)
  return rest
    .split(pathOf(platform).sep)
    .filter((segment) => segment !== '')
    .join('/')
}

/** Where a canonical path is found: the platform's rules and its disk's real-path call. */
export interface PathDisk {
  platform: NodeJS.Platform
  /** The OS's own real path (`fs.realpathSync.native`); throws ENOENT for a missing path. */
  realpath: (path: string) => string
}

/**
 * The canonical form of an absolute path: the real path of its deepest existing ancestor, then
 * the remaining segments as given. Null for a relative path, a `.` or `..` segment (with either
 * separator on Windows), or any error but "does not exist". Never throws.
 */
export function canonicalPath(path: string, disk: PathDisk): string | null {
  const p = pathOf(disk.platform)
  if (!p.isAbsolute(path)) return null
  const separators = disk.platform === 'win32' ? /[\\/]/ : /\//
  if (path.split(separators).some((segment) => segment === '.' || segment === '..')) return null
  let existing = path
  const rest: string[] = []
  for (;;) {
    try {
      return trimmed(p.join(disk.realpath(existing), ...[...rest].reverse()), disk.platform)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
    const parent = p.dirname(existing)
    if (parent === existing) return null
    rest.push(p.basename(existing))
    existing = parent
  }
}

/**
 * How the process rules reach the OS: a program run with its arguments and no shell, and a
 * signal sent. Injected, so their datasets run on any OS.
 */
export interface ProcessHost {
  /** Runs `command` with `args`, no shell; never throws. A program that cannot start: status null. */
  run(
    command: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
  ): { status: number | null; stdout: string }
  /** Sends `signal` (0 asks only); false when there is no such process. */
  kill(pid: number, signal: NodeJS.Signals | 0): boolean
}

/** This machine. */
export const nodeHost: ProcessHost = {
  run: (command, args, env) => {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      ...(env === undefined ? {} : { env }),
    })
    return { status: result.status, stdout: result.stdout ?? '' }
  },
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal)
      return true
    } catch (error) {
      // EPERM: there is such a process, only not ours to signal.
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  },
}

/** Whether a process with this pid exists. */
export function isAlive(pid: number, host: ProcessHost): boolean {
  return host.kill(pid, 0)
}

/**
 * Ends a process and what it started. On macOS and Ubuntu: SIGTERM to its process group (to the
 * process alone when it leads none), then SIGKILL once `graceMs` is over. On Windows, which has
 * neither: `taskkill /T /F`, which reaches every process whose parent is still running, and not
 * one whose parent has exited (AIDP-280). A process already gone is not an error.
 */
export async function endTree(
  pid: number,
  options: {
    platform: NodeJS.Platform
    host: ProcessHost
    graceMs: number
    env?: NodeJS.ProcessEnv
  },
): Promise<void> {
  const { platform, host, graceMs } = options
  if (platform === 'win32') {
    const root = (options.env ?? process.env).SystemRoot || 'C:\\Windows'
    host.run(win32.join(root, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)])
    return
  }
  let target = -pid
  if (!host.kill(target, 'SIGTERM')) {
    target = pid
    if (!host.kill(target, 'SIGTERM')) return
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!host.kill(target, 0)) return
    await new Promise((done) => setTimeout(done, 50))
  }
  if (host.kill(target, 0)) host.kill(target, 'SIGKILL')
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * What a process is, and when it started: its whole command line on macOS and Ubuntu (`ps`, in
 * the C locale so its start time is never translated), its program name on Windows (PowerShell's
 * `Win32_Process`; `tasklist` gives no start time). Null for no such process, or an answer that
 * does not parse.
 */
export function describeProcess(
  pid: number,
  options: { platform: NodeJS.Platform; host: ProcessHost },
): { command: string; startedAt: Date } | null {
  const { platform, host } = options
  if (platform === 'win32') {
    const query = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o'); $p.Name }`
    const { stdout } = host.run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      query,
    ])
    const [when, name] = stdout.split(/\r?\n/).map((line) => line.trim())
    if (when === undefined || name === undefined || when === '' || name === '') return null
    const startedAt = new Date(when)
    return Number.isNaN(startedAt.getTime()) ? null : { command: name, startedAt }
  }
  const { status, stdout } = host.run('ps', ['-o', 'lstart=,command=', '-p', String(pid)], {
    ...process.env,
    LC_ALL: 'C',
  })
  if (status !== 0) return null
  const found =
    /^\s*\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.*?)\s*$/s.exec(stdout)
  const month = MONTHS.indexOf(found?.[1] ?? '')
  if (found === null || month === -1) return null
  const [day, hours, minutes, seconds, year] = found.slice(2, 7).map(Number)
  return {
    command: found[7] ?? '',
    startedAt: new Date(year ?? 0, month, day, hours, minutes, seconds),
  }
}

/** Each real pid once, in order. */
function unique(pids: number[]): number[] {
  return [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]
}

/** The pids in `text` that `pattern`'s first group captures, each once, in order. */
function pidsIn(text: string, pattern: RegExp): number[] {
  return unique([...text.matchAll(pattern)].map((found) => Number(found[1])))
}

/**
 * The pids listening on a TCP port, as the OS names them; `[]` for none, null when the OS did not
 * say. On Windows `netstat -ano` for TCP and TCPv6, whose listening rows are told by their remote
 * address (`0.0.0.0:0`, `[::]:0`) and not by their state word, which Windows translates. On macOS
 * `lsof`; on Ubuntu `lsof`, else `ss` when `lsof` is not installed.
 */
export function portHolders(
  port: number,
  options: { platform: NodeJS.Platform; host: ProcessHost; env?: NodeJS.ProcessEnv },
): number[] | null {
  const { platform, host } = options
  if (platform === 'win32') {
    const root = (options.env ?? process.env).SystemRoot || 'C:\\Windows'
    const netstat = win32.join(root, 'System32', 'netstat.exe')
    const pids: number[] = []
    for (const family of ['TCP', 'TCPv6']) {
      const { status, stdout } = host.run(netstat, ['-ano', '-p', family])
      if (status !== 0) return null
      for (const line of stdout.split(/\r?\n/)) {
        const [proto, local, remote, , pid, ...rest] = line.trim().split(/\s+/)
        if (proto !== 'TCP' || rest.length > 0 || pid === undefined) continue
        if (remote !== '0.0.0.0:0' && remote !== '[::]:0') continue
        if (!local?.endsWith(`:${port}`)) continue
        pids.push(Number(pid))
      }
    }
    return unique(pids)
  }
  const lsof = host.run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
  if (lsof.status === 0 || lsof.status === 1) return pidsIn(lsof.stdout, /^\s*(\d+)\s*$/gm)
  if (platform !== 'linux' || lsof.status !== null) return null
  const ss = host.run('ss', ['-Hltnp', `sport = :${port}`])
  return ss.status === 0 ? pidsIn(ss.stdout, /pid=(\d+)/g) : null
}

/** The runner's home: `BOARD_HOME`, trimmed, when it is set and not empty; else `~/.aidp`. */
export function boardHome(env: NodeJS.ProcessEnv, homedir: string): string {
  return env.BOARD_HOME?.trim() || join(homedir, '.aidp')
}

/** Whether a URL's host name is this machine's own: `localhost`, `127.…` or `::1`. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d+){3}$/.test(hostname)
}

/**
 * The home a runner serving `BOARD_URL` keeps, so that two boards never share one: `BOARD_HOME`
 * when set; else `~/.aidp` for a board on this machine, and `~/.aidp/boards/<host>[-<port>]` for
 * any other. The server's home is `boardHome`, whatever `BOARD_URL` says.
 */
export function runnerHome(env: NodeJS.ProcessEnv, homedir: string): string {
  const home = boardHome(env, homedir)
  const url = env.BOARD_URL?.trim()
  if (env.BOARD_HOME?.trim() || !url || !URL.canParse(url)) return home
  const { hostname, port } = new URL(url)
  if (isLoopbackHost(hostname)) return home
  // An IPv6 address's brackets and colons are not a folder name on every OS.
  const host = hostname.replace(/[[\]]/g, '').replaceAll(':', '_')
  return join(home, 'boards', port === '' ? host : `${host}-${port}`)
}

/** The file in the runner's home that asks its daemon to stop (AIDP-265). */
export const STOP_REQUEST = 'runner.stop'
