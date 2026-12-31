import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type { PhaseName, RunnerEvent, SessionTotals } from '../contract.js'
import { describeProcess, endTree, isAlive, nodeHost, pathOf } from '@board/platform'
import { newEvent, type EventSink } from '../sink.js'
import { StreamNormalizer } from '../stream/normalize.js'
import { childEnv, RUN_ENV } from '../child-env.js'
import { accountEnv, type SignIn, type SignInChoice } from '../claude-env.js'
import { hookless } from '../clone.js'
import { isUntestedClaudeVersion, TESTED_CLAUDE_SERIES } from '../claude-version.js'
import type { RunContainer } from '../container/run-container.js'
import { IN_CONTAINER } from '../container/paths.js'
import { PHASES, helpModel, type HelpMode } from './agents.js'
import { addDirsOf, buildClaudeArgs } from './claude-args.js'
import { CODE_MOVED_MARKER, PAUSED_MARKER, readExcluded } from './run-dir.js'
import { decide, needsRead, readGit, startCeiling } from '../context-ceiling.js'
import { realExec, type Exec } from '../exec.js'

export interface ProcessInput {
  runId: string
  phaseId: string
  phase: PhaseName
  attempt: number
  /** The handoff when starting a session; the owner's answer, or a nudge, when resuming one. */
  prompt: string
  sessionId: string
  resume: boolean
  worktree: string
  runDir: string
  budgetUsd: number | null
  /** The session's totals as its previous process's result reported them (spec §7). */
  baseline: Record<string, SessionTotals>
  token: string
  /** The key of the project the process is for: how it signs in is the project's choice. */
  project?: string | null
  /** A help's mode: its model and effort come from the mode, for the first process and a resume. */
  helpMode?: HelpMode
  /** The tools of this session when they differ from the phase's: a mockup run's, by its request. */
  tools?: string[]
}

export interface ProcessTiming {
  /** How long a paused process has to end its turn before it is ended. */
  pauseGraceMs: number
  /** How long a process has after the interrupt before its tree is ended. */
  stopGraceMs: number
  markerPollMs: number
}

export interface ProcessDeps extends ProcessTiming {
  sink: EventSink
  claudeBin: string
  boardUrl: string
  /**
   * The board's untested-Claude setting, read before this work: when false, a process whose `init` line reports a Claude Code newer
   * than the tested series is ended and the step fails with a `StartFailure`.
   */
  allowUntested: boolean
  /** The runner's code fingerprint at its start: the guard compares it with its own. */
  runnerCode: string
  /** The owner cancelled the run. */
  signal?: AbortSignal
  /** The daemon is stopping. */
  shutdown?: AbortSignal
  /** The heartbeat's backstop for a pause the marker never showed. */
  pauseRequested?: () => boolean
  /** A Build process whose context reaches this ends at its next clean commit; none for no ceiling. */
  contextCeiling?: number
  /** Runs the ceiling's git reads; the real one when absent. */
  ceilingExec?: Exec
  /** An isolated run's container: the process runs in it rather than on this machine. */
  box?: RunContainer
  /** Settles how the process signs in, asked before each one; absent, the machine's login. */
  signIn?: SignIn
}

export type Stopped = 'no' | 'paused' | 'cancelled' | 'shutdown' | 'ceiling'

/** Where a process ended at the ceiling (R6). */
export interface CeilingStop {
  /** The context of the message it was ended at. */
  context: number
  /** HEAD as the crossing message ended. */
  reference: string
  /** HEAD as it was ended. */
  head: string
  /** The main session's last assistant text, when it had any. */
  lastText: string | null
}

export interface ProcessResult {
  exitCode: number
  /** Why the process ended, if not of its own accord — or that it paused and ended itself. */
  stopped: Stopped
  /** The runner ended it with a signal: Claude Code's own totals miss part of it (spec §3). */
  interrupted: boolean
  normalizer: StreamNormalizer
  stderrTail: string
  /** The Claude account the process used: its name, or `machine`. */
  account?: string
  /** Set when the process was ended at the context ceiling, even if a later stop changed `stopped`. */
  ceiling: CeilingStop | null
}

const STDERR_LINES = 50
/** Once a process outlived its stop grace: how long its group has between SIGTERM and SIGKILL. */
const TREE_GRACE_MS = 1_000
const pidFile = (input: ProcessInput) => join(input.runDir, `${input.phase}-${input.attempt}.pid`)

/** How long before its pid file a recorded process may have started and still be the one. */
const LEFTOVER_START_WINDOW_MS = 60_000

/**
 * Whether the process a pid file names is the Claude Code it recorded: its command line holds the
 * binary's name on macOS and Ubuntu, and its program name is the binary's, ignoring case, on
 * Windows; and it started no later than the pid file was written, and at most 60 s before. A pid
 * reused after a reboot, or by the owner's own Claude Code, fails one or the other.
 */
export function isLeftoverClaude(o: {
  platform: NodeJS.Platform
  claudeBin: string
  described: { command: string; startedAt: Date } | null
  pidFileWrittenAt: Date
}): boolean {
  if (o.described === null) return false
  const name = pathOf(o.platform).basename(o.claudeBin)
  const matches =
    o.platform === 'win32'
      ? o.described.command.toLowerCase() === name.toLowerCase()
      : o.described.command.includes(name)
  const started = o.described.startedAt.getTime()
  const written = o.pidFileWrittenAt.getTime()
  return matches && started <= written && started >= written - LEFTOVER_START_WINDOW_MS
}

/**
 * A process its runner left running — the runner died, the process did not — would write to the
 * session alongside a resume. It is ended first, with what it started; but only if it is the
 * Claude Code the pid file recorded (`isLeftoverClaude`). Its stdin is not this runner's, so no
 * interrupt can reach it.
 */
async function endLeftover(input: ProcessInput, deps: ProcessDeps): Promise<void> {
  const file = pidFile(input)
  if (!existsSync(file)) return
  const pid = Number(readFileSync(file, 'utf8').trim())
  const pidFileWrittenAt = statSync(file).mtime
  rmSync(file, { force: true })
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid, nodeHost)) return
  const described = describeProcess(pid, { platform: process.platform, host: nodeHost })
  const recorded = { platform: process.platform, claudeBin: deps.claudeBin, pidFileWrittenAt }
  if (!isLeftoverClaude({ ...recorded, described })) return
  await endTree(pid, { platform: process.platform, host: nodeHost, graceMs: deps.stopGraceMs })
}

/** What a resume tells the session after the runner restarted on its new code. */
export const CODE_RESTARTED =
  'The runner restarted on its new code since your last turn; tool calls work again.'

/** The command and output of the block the moved-code check makes. */
export const CODE_CHECK_COMMAND = 'runner code check'
export const CODE_CHECK_OUTPUT = [
  "The runner's code changed since the runner started.",
  'The runner restarts itself once it has no run in hand.',
  'Resume then continues the run.',
].join('\n')

/** The command of the failure the per-process version check makes. */
export const VERSION_CHECK_COMMAND = 'claude version check'

/** The output of that failure: what was found, what was tested, and what the owner does. */
export function untestedVersionOutput(version: string): string {
  return [
    `Claude Code ${version} is newer than the tested series ${TESTED_CLAUDE_SERIES}, so its process was ended.`,
    `Install a ${TESTED_CLAUDE_SERIES} version, or allow it in the board's Settings (on a hosted board, on this runner's switch on the Runners page), then press Resume.`,
  ].join('\n')
}

/** The Claude Code process could not be started: the binary as the command, the hint as output. */
export class StartFailure extends Error {
  constructor(
    readonly command: string,
    readonly output: string,
  ) {
    super(output)
  }
}

const codeOf = (error: unknown): string | undefined => {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' ? code : undefined
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** What spawn throws, at once, for a `CLAUDE_BIN` that is not a program: Windows says `UNKNOWN`. */
const NOT_A_PROGRAM = ['UNKNOWN', 'EFTYPE']

function checkClaudeBin(deps: ProcessDeps): string {
  const onPath = /[\\/]/.test(deps.claudeBin) ? '' : " and that it is on the runner's PATH"
  return `Check CLAUDE_BIN in the runner's environment${onPath}, then Resume`
}

function syncOutput(error: unknown, deps: ProcessDeps): string {
  const code = codeOf(error)
  const hint =
    code !== undefined && NOT_A_PROGRAM.includes(code)
      ? checkClaudeBin(deps)
      : 'Resume will retry the same arguments'
  return [messageOf(error), code, hint].filter((line) => line !== undefined).join('\n')
}

function asyncOutput(error: NodeJS.ErrnoException, input: ProcessInput, deps: ProcessDeps): string {
  const code = codeOf(error)
  let hint: string
  if (code === 'ENOENT' || code === 'EACCES') {
    if (!existsSync(input.worktree)) {
      hint = `The run's worktree is missing: ${input.worktree}. Check the run, then Resume`
    } else {
      hint = checkClaudeBin(deps)
    }
  } else {
    hint = 'Resume starts the process again'
  }
  return [error.message, code, hint].filter((line) => line !== undefined).join('\n')
}

/** One `claude -p` launch: starting or resuming the phase's session (slice 2 spec, §6). */
export async function runProcess(input: ProcessInput, deps: ProcessDeps): Promise<ProcessResult> {
  const config = PHASES[input.phase]
  const { model, effort } =
    input.phase === 'help' && input.helpMode !== undefined ? helpModel(input.helpMode) : config
  const label = `${input.phase}-${input.attempt}`
  const { box } = deps
  // Settled before anything starts: a sign-in that cannot be settled starts no process.
  const signedIn: SignInChoice =
    deps.signIn === undefined
      ? { account: 'machine' }
      : await deps.signIn({ project: input.project ?? null, isolated: box !== undefined })
  // Sent with the first events the process says, so a process the version check refuses leaves none.
  let accountPending = true
  const stamp = (events: RunnerEvent[]): void => {
    const first = events[0]
    if (!accountPending || first === undefined) return
    accountPending = false
    first.payload = { ...first.payload, claude_account: signedIn.account }
  }
  // A container an earlier daemon left is stopped as it is made ready, which ends what was in it.
  if (box === undefined) await endLeftover(input, deps)
  rmSync(join(input.runDir, PAUSED_MARKER), { force: true })

  const normalizer = new StreamNormalizer({
    runId: input.runId,
    phaseId: input.phaseId,
    agent: config.agent,
    baseline: input.baseline,
  })
  const markerPath = join(input.runDir, CODE_MOVED_MARKER)
  const restarted = input.resume && existsSync(markerPath)
  const said = restarted ? `${CODE_RESTARTED}\n\n${input.prompt}` : input.prompt
  const prompt = box === undefined ? said : box.translate(said)
  const runDir = box === undefined ? input.runDir : IN_CONTAINER.runDir
  const inRunDir = (file: string) => (box === undefined ? join(runDir, file) : `${runDir}/${file}`)
  const addDirs = addDirsOf(input.runDir)
  const args = buildClaudeArgs({
    sessionId: input.sessionId,
    resume: input.resume,
    role: config.agent,
    model,
    effort,
    permissionMode: config.permissionMode,
    tools: input.tools ?? config.tools,
    agentsPath: inRunDir('agents.json'),
    settingsPath: inRunDir('settings.json'),
    mcpPath: inRunDir('mcp.json'),
    budgetUsd: input.budgetUsd,
    addDirs: box === undefined ? addDirs : addDirs.map((dir) => box.translate(dir)),
  })
  /** What the process is given beyond the environment it starts with. */
  const vars: Record<string, string> = {
    ...RUN_ENV,
    BOARD_URL: deps.boardUrl,
    BOARD_RUN_TOKEN: input.token,
    BOARD_RUN_ID: input.runId,
    BOARD_PHASE_ID: input.phaseId,
    BOARD_PHASE: input.phase,
    BOARD_AGENT: config.agent,
    BOARD_RUN_DIR: runDir,
    BOARD_WORKTREE: box === undefined ? input.worktree : IN_CONTAINER.worktree,
    BOARD_RUNNER_CODE: deps.runnerCode,
    ...(box === undefined ? {} : { BOARD_LINKED_DIR: IN_CONTAINER.linked }),
    // Claude Code offers a PowerShell tool on Windows; the guard's command rules read Bash
    // only, so it is turned off here and refused by the guard as well.
    CLAUDE_CODE_USE_POWERSHELL_TOOL: '0',
    // Verify and help pause past five minutes rarely: they write the cheaper five-minute
    // cache entries, not the one-hour ones. Set after `childEnv`, so it overrides.
    ...(input.phase === 'verify' || input.phase === 'help' ? { FORCE_PROMPT_CACHING_5M: '1' } : {}),
  }
  let exited = false
  let child: ChildProcessByStdio<Writable, Readable, Readable>
  if (box !== undefined) {
    child = await box.spawn(['claude', ...args], box.claudeEnv(vars, signedIn.token))
  } else {
    try {
      child = spawn(deps.claudeBin, args, {
        cwd: input.worktree,
        env: {
          ...(signedIn.token === undefined
            ? childEnv(process.env)
            : accountEnv(process.env, signedIn.token)),
          ...vars,
        },
        // Stdin carries the prompt and, to stop the turn, an interrupt (AIDP-265).
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group: Ctrl-C at the daemon's terminal reaches the daemon, which stops
        // the process itself and blocks the run, rather than the process dying under it; the group
        // is what `endTree` ends. On Windows `detached` gives no group, only a console whose
        // children would each open a window. There `windowsHide` gives it a hidden console of its
        // own, which no terminal's Ctrl-C reaches, and the interrupt on stdin stops it.
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      throw new StartFailure(deps.claudeBin, syncOutput(error, deps))
    }
  }
  rmSync(markerPath, { force: true })
  // Attached before the first write: a process that has exited, or never started, makes a write
  // fail with EPIPE, and an 'error' with no listener would end the daemon. It is recorded only.
  child.stdin.on('error', (error) => {
    appendFileSync(join(input.runDir, `${label}.stderr.log`), `stdin: ${error.message}\n`)
  })
  /** Ends stdin once: Claude Code then exits when its turn is over. */
  const endInput = () => {
    if (!child.stdin.writableEnded) child.stdin.end()
  }
  child.stdin.write(
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`,
  )
  // Attached before anything yields: a spawn failure is emitted on the next tick, and an
  // 'error' with no listener is an uncaught exception that would end the daemon. The first of
  // 'error' (before a pid) and 'close' settles the wait; the 'close' that follows a start
  // failure carries a negative errno and is ignored.
  const ended = new Promise<{ code: number } | { failure: StartFailure }>((resolve) => {
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        resolve({ failure: new StartFailure(deps.claudeBin, asyncOutput(error, input, deps)) })
      } else {
        appendFileSync(join(input.runDir, `${label}.stderr.log`), `${error.message}\n`)
      }
    })
    child.on('close', (code) => {
      exited = true
      resolve({ code: code ?? 1 })
    })
  })
  if (box === undefined && child.pid !== undefined) writeFileSync(pidFile(input), String(child.pid))

  let stopped: Stopped = 'no'
  let interrupted = false
  let stopping = false
  let resultSeen = false
  const timers: NodeJS.Timeout[] = []
  /**
   * An interrupt on stdin, on every OS: Claude Code stops its turn and its tools' processes, and
   * writes its result with its totals (AIDP-265). Sent once, and only while the turn runs; a stop
   * that finds the result already in sends nothing and leaves `interrupted` false. Either way,
   * a process still there `stopGraceMs` later is ended with everything it started.
   */
  const stop = (why: Exclude<Stopped, 'no'>) => {
    if (exited) return
    // A pause, a cancel or a shutdown wins over a ceiling stop already in progress.
    if (stopping) {
      if (stopped === 'ceiling' && why !== 'ceiling') stopped = why
      return
    }
    stopping = true
    stopped = why
    if (!resultSeen && !child.stdin.writableEnded) {
      // Kept for every stop the runner made: an interrupt can cut a message in flight, which
      // the result's totals may not count, so the Cost tab's comparison still exempts it.
      interrupted = true
      child.stdin.write(
        `${JSON.stringify({ type: 'control_request', request_id: `stop-${label}`, request: { subtype: 'interrupt' } })}\n`,
      )
    }
    timers.push(
      setTimeout(() => {
        if (exited) return
        // Ended before its result, its totals miss part of the turn; after it, they are whole.
        if (!resultSeen) interrupted = true
        // Stopping the container ends the process and everything it started.
        if (box !== undefined) return void box.stop()
        if (child.pid === undefined) return
        void endTree(child.pid, {
          platform: process.platform,
          host: nodeHost,
          graceMs: TREE_GRACE_MS,
        })
      }, deps.stopGraceMs),
    )
  }
  const onCancel = () => stop('cancelled')
  const onShutdown = () => stop('shutdown')
  deps.signal?.addEventListener('abort', onCancel, { once: true })
  deps.shutdown?.addEventListener('abort', onShutdown, { once: true })
  if (deps.signal?.aborted) onCancel()
  if (deps.shutdown?.aborted) onShutdown()

  // The marker is the pause's own signal; the heartbeat's word is the backstop (spec §6).
  let pausing = false
  const poll = setInterval(() => {
    if (pausing) return
    if (existsSync(join(input.runDir, PAUSED_MARKER)) || deps.pauseRequested?.() === true) {
      pausing = true
      if (stopped === 'no' || stopped === 'ceiling') stopped = 'paused'
      timers.push(setTimeout(() => stop('paused'), deps.pauseGraceMs))
    }
  }, deps.markerPollMs)

  const stderr: string[] = []
  createInterface({ input: child.stderr }).on('line', (line) => {
    appendFileSync(join(input.runDir, `${label}.stderr.log`), `${line}\n`)
    stderr.push(line)
    if (stderr.length > STDERR_LINES) stderr.shift()
  })

  // The ceiling's check runs as each main-session message ends, one at a time, in order (R3).
  const ceiling = input.phase === 'build' ? deps.contextCeiling : undefined
  // An isolated run's clone is the agent's to configure, and this machine reads it.
  const exec = deps.ceilingExec ?? realExec
  const ceilingExec = box === undefined ? exec : hookless(exec)
  let ceilingState = startCeiling()
  let ceilingStop: CeilingStop | null = null
  let lastSeen: unknown = null
  let checks = Promise.resolve()
  const checkCeiling = async (message: { context: number; stopReason: string | null }) => {
    if (ceiling === undefined || stopping || exited) return
    try {
      const read = needsRead(ceilingState, ceiling, message.context)
        ? await readGit(input.worktree, ceilingExec)
        : null
      if (stopping || exited) return
      const out = decide(ceilingState, ceiling, message, read, readExcluded(input.runDir))
      ceilingState = out.state
      if (out.end && ceilingState.reference !== null && out.head !== null) {
        ceilingStop = {
          context: message.context,
          reference: ceilingState.reference,
          head: out.head,
          lastText: normalizer.lastText,
        }
        stop('ceiling')
      }
    } catch {
      // A check that fails leaves the process running.
    }
  }

  let untested: StartFailure | null = null
  let treeEnded: Promise<unknown> = Promise.resolve()
  // Lines are handled in order; a slow send never reorders two events.
  let pending = Promise.resolve()
  createInterface({ input: child.stdout }).on('line', (line) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      appendFileSync(join(input.runDir, `${label}.stdout-noise.log`), `${line}\n`)
      return
    }
    // Once a process of an untested version is found, nothing it says is handled.
    if (untested !== null) return
    const events = normalizer.push(parsed)
    if (
      !deps.allowUntested &&
      normalizer.version !== null &&
      isUntestedClaudeVersion(normalizer.version)
    ) {
      untested = new StartFailure(VERSION_CHECK_COMMAND, untestedVersionOutput(normalizer.version))
      if (box !== undefined) treeEnded = box.stop()
      else if (child.pid !== undefined)
        treeEnded = endTree(child.pid, { platform: process.platform, host: nodeHost, graceMs: 0 })
      return
    }
    stamp(events)
    if (events.length > 0) pending = pending.then(() => deps.sink.send(events))
    const message = normalizer.lastMessage
    if (message !== null && message !== lastSeen) {
      lastSeen = message
      checks = checks.then(() => checkCeiling(message))
    }
    // The turn is over: Claude Code waits for more input until stdin ends.
    if ((parsed as { type?: unknown } | null)?.type === 'result') {
      resultSeen = true
      endInput()
    }
  })

  const settled = await ended
  clearInterval(poll)
  for (const timer of timers) clearTimeout(timer)
  deps.signal?.removeEventListener('abort', onCancel)
  deps.shutdown?.removeEventListener('abort', onShutdown)
  rmSync(pidFile(input), { force: true })
  if ('failure' in settled) throw settled.failure
  if (untested !== null) {
    await treeEnded
    await pending
    throw untested
  }
  const exitCode = settled.code
  // A marker that went down as the process ended still means it paused.
  if ((stopped === 'no' || stopped === 'ceiling') && existsSync(join(input.runDir, PAUSED_MARKER)))
    stopped = 'paused'
  // A stopped process may have left others running in its container: none outlives the stop.
  if (box !== undefined && stopped !== 'no') await box.stop()
  await pending
  await checks

  const closing = normalizer.finish()
  const result = normalizer.result
  const ok = exitCode === 0 && result !== null && !result.isError
  if (!ok && !interrupted && stopped === 'no' && !normalizer.sessionGone) {
    closing.push(
      newEvent(
        { runId: input.runId, phaseId: input.phaseId, agent: config.agent, type: 'error' },
        {
          payload: {
            exit_code: exitCode,
            subtype: result?.subtype ?? null,
            stderr_tail: stderr.join('\n'),
          },
        },
      ),
    )
  }
  stamp(closing)
  await deps.sink.send(closing)
  return {
    exitCode,
    stopped,
    interrupted,
    normalizer,
    stderrTail: stderr.join('\n'),
    account: signedIn.account,
    ceiling: ceilingStop,
  }
}
