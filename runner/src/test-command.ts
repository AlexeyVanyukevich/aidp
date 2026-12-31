import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AwakeTime } from './awake-time.js'
import { childEnv, RUN_ENV } from './child-env.js'
import type { RunContainer } from './container/run-container.js'
import { endTree, nodeHost, projectShell } from '@board/platform'
import type { Refusal } from './refusal.js'

/**
 * What a setup or test command on this machine is given: the runner's environment as a child
 * gets it and `extra`, with no Claude Code credential (names compared ignoring case).
 */
export function machineCommandEnv(
  env: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const merged = { ...childEnv(env), ...extra }
  return Object.fromEntries(
    Object.entries(merged).filter(([name]) => name.toUpperCase() !== 'CLAUDE_CODE_OAUTH_TOKEN'),
  )
}

export interface TestRun {
  exitCode: number | null
  timedOut: boolean
  output: string
  truncated: boolean
  /** Wall-clock time, slept time included. */
  durationMs: number
  /** How much of the command's time the machine slept; 0 when it did not run. */
  sleptMs: number
  /**
   * The daemon had begun to stop by the time the command ended, whoever ended it: its result
   * says nothing about the code (AIDP-265).
   */
  stopped: boolean
}

/** Once a command's tree has been ended: how long its output may take to close. */
const OUTPUT_WAIT_MS = 5_000
/** How long a command's group has between SIGTERM and SIGKILL on macOS and Ubuntu. */
const TREE_GRACE_MS = 5_000
/** How often the clock is read while a command runs, so that a long gap means a sleep. */
const READ_MS = 500

/**
 * The project's own test command, run by the runner rather than an agent, so Verify always
 * sees what the suite says. Output and time are bounded: a flood keeps its tail, which is where
 * a test runner prints its summary, and a hang, or a daemon stop (`signal`), ends it with
 * everything it started. The timeout counts only time the machine was awake.
 */
export async function runTestCommand(
  command: string,
  cwd: string,
  options: {
    timeoutMs: number
    maxBytes?: number
    env?: Record<string, string>
    shell?: string
    signal?: AbortSignal
    /** An isolated run's container: the command runs in its clone there. */
    box?: RunContainer
    clock?: () => number
  },
): Promise<TestRun> {
  const maxBytes = options.maxBytes ?? 1_048_576
  const clock = options.clock ?? Date.now
  const started = clock()
  if (options.signal?.aborted === true)
    return {
      exitCode: null,
      timedOut: false,
      output: 'The runner was stopping, so the command did not run.\n',
      truncated: false,
      durationMs: 0,
      sleptMs: 0,
      stopped: true,
    }
  const { box } = options
  const extra = { ...options.env, ...RUN_ENV }
  // A run that cannot be isolated blocks: the error is the caller's, not the command's result.
  await box?.ensure()
  let shell = 'sh'
  try {
    if (box === undefined)
      shell = options.shell ?? projectShell({ platform: process.platform, env: process.env })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      exitCode: null,
      timedOut: false,
      output: `No shell was found to run the command, so it did not run: ${message}\n`,
      truncated: false,
      durationMs: clock() - started,
      sleptMs: 0,
      stopped: false,
    }
  }
  // In a container the temporary home is made there, by the launcher.
  let home = ''
  try {
    if (box === undefined) home = await mkdtemp(join(tmpdir(), 'aidp-command-'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      exitCode: null,
      timedOut: false,
      output: `No temporary BOARD_HOME could be created, so the command did not run: ${message}\n`,
      truncated: false,
      durationMs: clock() - started,
      sleptMs: 0,
      stopped: false,
    }
  }
  const contained =
    box === undefined
      ? null
      : await box.spawn([shell, '-c', command], box.commandEnv(extra), {
          temporaryHome: true,
        })
  contained?.stdin.end()
  return new Promise((resolve) => {
    const child =
      contained ??
      spawn(shell, ['-c', command], {
        cwd,
        env: { ...machineCommandEnv(process.env, extra), BOARD_HOME: home },
        // A process group of its own, which `endTree` ends; on Windows `detached` would only
        // give it a console window of its own, and `endTree` follows its children instead.
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    // Chunks are queued and the oldest dropped once the rest alone fill the cap, so a chunk
    // costs nothing in proportion to what is kept; the queue is joined once, at close.
    const chunks: Buffer[] = []
    let kept = 0
    let truncated = false
    const keep = (chunk: Buffer) => {
      chunks.push(chunk)
      kept += chunk.length
      while (chunks.length > 1 && kept - chunks[0]!.length >= maxBytes) {
        kept -= chunks.shift()!.length
        truncated = true
      }
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)

    let timedOut = false
    let ending = false
    let settled = false
    let exitCode: number | null = null
    child.on('exit', (code) => {
      exitCode = code
    })
    const settle = async (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onStop)
      try {
        if (home !== '') await rm(home, { recursive: true, force: true })
      } catch {
        // A directory that cannot be removed does not change what the command did.
      }
      // A cut may land inside a multi-byte character; drop the broken start rather than show it.
      let buffer = Buffer.concat(chunks)
      if (buffer.length > maxBytes) {
        buffer = buffer.subarray(buffer.length - maxBytes)
        truncated = true
      }
      const output = buffer.toString('utf8').replace(/^�+/, '')
      const now = clock()
      time.read(now)
      resolve({
        exitCode: timedOut ? null : code,
        timedOut,
        output,
        truncated,
        durationMs: now - started,
        sleptMs: time.sleptMs,
        stopped: options.signal?.aborted === true,
      })
    }
    /** Ends the command and what it started; a process left holding a pipe is not waited for. */
    const end = () => {
      if (ending || (box === undefined && child.pid === undefined)) return
      ending = true
      // Stopping the container ends the command and everything it started.
      void (
        box !== undefined
          ? box.stop()
          : endTree(child.pid!, {
              platform: process.platform,
              host: nodeHost,
              graceMs: TREE_GRACE_MS,
            })
      ).then(() => {
        setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
          void settle(exitCode)
        }, OUTPUT_WAIT_MS).unref()
      })
    }
    // Counted from here, once the command has been started: making a container ready is not in it.
    const time = new AwakeTime(clock())
    let timer: NodeJS.Timeout
    const readLater = () => {
      const left = options.timeoutMs - time.awakeMs
      timer = setTimeout(
        () => {
          time.read(clock())
          if (!timedOut && time.awakeMs >= options.timeoutMs) {
            timedOut = true
            end()
          }
          readLater()
        },
        timedOut ? READ_MS : Math.min(READ_MS, left),
      )
    }
    readLater()
    const onStop = () => end()
    options.signal?.addEventListener('abort', onStop, { once: true })
    // A stop that came while the temporary home was made fired before the listener was there.
    if (options.signal?.aborted === true) end()

    child.on('close', (code) => void settle(code))
  })
}

/** What a run of the test command came to; `failed` is the only result that sends Build round. */
export type TestVerdict = 'passed' | 'failed' | 'timed_out' | 'not_run'

/** Decided in this order: `timedOut` first, never `exitCode === null` alone. */
export function classifyTestRun(run: Pick<TestRun, 'exitCode' | 'timedOut'>): TestVerdict {
  if (run.timedOut) return 'timed_out'
  if (run.exitCode === 0) return 'passed'
  if (run.exitCode !== null) return 'failed'
  return 'not_run'
}

const REPORT_CHARS = 20_000
const BLOCK_CHARS = 4_096

const OUT_OF_PLAN_ASK =
  "If a failing file is outside the plan and your change breaks it, call `request_approval` with kind `out_of_plan`, naming that file and any file its failure depends on (a fixture, a global setup), then end your turn. Without an allowance, change only the plan's files."
const OUT_OF_PLAN_OTHER =
  'If the failure is not caused by your change, say so in your summary and change nothing for it.'

/** What a block raised on a command's result says of how it ended. */
export interface CommandFacts {
  exit_code: number | null
  timed_out: boolean
  /** The limit the command ran under. */
  timeout_seconds: number
  slept_ms: number
}

export function commandFacts(
  run: Pick<TestRun, 'exitCode' | 'timedOut' | 'sleptMs'>,
  timeoutMs: number,
): CommandFacts {
  return {
    exit_code: run.exitCode,
    timed_out: run.timedOut,
    timeout_seconds: timeoutMs / 1000,
    slept_ms: run.sleptMs,
  }
}

/** A time in whole seconds, at least one, written in `h`, `min` and `s` with no zero unit. */
export function formatDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000))
  const units: [number, string][] = [
    [Math.floor(total / 3600), 'h'],
    [Math.floor(total / 60) % 60, 'min'],
    [total % 60, 's'],
  ]
  return units
    .filter(([value]) => value > 0)
    .map(([value, unit]) => `${value} ${unit}`)
    .join(' ')
}

/** The report the next Build reads when the test command failed. */
export function testCommandReport(
  command: string,
  run: Pick<TestRun, 'exitCode' | 'output' | 'truncated' | 'sleptMs'>,
): string {
  const cut = run.truncated || run.output.length > REPORT_CHARS
  return [
    'The test command failed, so nothing was verified.',
    '',
    `Command: \`${command}\``,
    `exit code: ${String(run.exitCode)}`,
    ...(run.sleptMs > 0
      ? [`The machine slept for ${formatDuration(run.sleptMs)} while the command ran.`]
      : []),
    ...(cut ? ['[output cut to its end]'] : []),
    '',
    run.output.slice(-REPORT_CHARS),
    '',
    "Make the command pass and commit, changing only the plan's files.",
    OUT_OF_PLAN_ASK,
    OUT_OF_PLAN_OTHER,
    '',
  ].join('\n')
}

/** The text a Build reads when the report file is missing. */
export function testCommandReportFallback(command: string): string {
  return `The test command \`${command}\` failed, so nothing was verified. Make it pass and commit, changing only the plan's files. ${OUT_OF_PLAN_ASK} ${OUT_OF_PLAN_OTHER}`
}

/** The instruction that ends every block the test command's result makes. */
export function fixInstruction(o: { worktree: string; command: string; base: string }): string {
  return `In ${o.worktree}, make \`${o.command}\` pass and commit the fix, then Resume. A failing file outside the plan that this branch breaks is first allowed with Allow files on this card, then fixed and committed in the worktree, then Resume. Only a failure that also happens on the base is fixed on the base branch: push the fix to \`origin/${o.base}\`, then Resume, and the tests stage rebases the branch onto it before the command runs. Only committed work is tested: Resume undoes uncommitted changes first, and a committed path the run does not allow blocks the run at the files gate.`
}

export const OUTSIDE_CAUSE =
  'If the cause was outside the code, for example the machine slept or the disk was full, Resume runs the command again as it is.'

/** The `output` of the block for a test command that failed on the last attempt. */
export function failedBlockOutput(
  run: Pick<TestRun, 'exitCode' | 'output'>,
  instruction: string,
  attempt: number,
): string {
  return [
    `the test command failed on attempt ${attempt}`,
    `exit code: ${String(run.exitCode)}`,
    run.output.slice(-BLOCK_CHARS),
    instruction,
  ].join('\n')
}

/** The `output` of the block for a test command that timed out or did not run. */
export function notPassedBlockOutput(
  run: Pick<TestRun, 'timedOut' | 'output'>,
  instruction: string,
): string {
  return [
    run.timedOut
      ? 'the test command was killed after its timeout'
      : 'the test command did not run or was killed',
    run.output.slice(-BLOCK_CHARS),
    OUTSIDE_CAUSE,
    instruction,
  ].join('\n')
}

/** The `output` of the block for a Build that changed nothing after a failed test command. */
export function unchangedBlockOutput(instruction: string): string {
  return ['the build changed nothing after the test command failed', instruction].join('\n')
}

/**
 * The lines of a test run's output that say Claude Code was refused, and the kind each means.
 * The sign-in line is Claude Code's own recorded wording, not the bare "Failed to authenticate"
 * an application under test may log: a project whose failing tests print that would block on
 * every Resume instead of going back to Build.
 */
const REFUSAL_LINES: readonly { start: string; kind: 'usage_limit' | 'sign_in' }[] = [
  { start: "You've hit your session limit", kind: 'usage_limit' },
  { start: "You've hit your weekly limit", kind: 'usage_limit' },
  { start: 'Failed to authenticate: OAuth session expired', kind: 'sign_in' },
]

/**
 * The refusal a failed test command's output holds: a line that, ignoring leading whitespace,
 * begins with one of the refusal texts. A line that only contains one is not a refusal.
 */
export function refusalInTestOutput(output: string): Refusal | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    const found = REFUSAL_LINES.find((r) => line.startsWith(r.start))
    if (found !== undefined)
      return { kind: found.kind, message: line, api_status: null, window: null, resets_at: null }
  }
  return null
}

/** The line starts, in charter's and the `run` script's own words, of a machine that lacks a prerequisite. */
const PREREQUISITE_LINES: readonly string[] = [
  'Docker is not installed.',
  'Docker is installed but not running.',
  'Chromium cannot start.',
]

/**
 * The first line of a test run's output that says this machine lacks Docker or Chromium: a line
 * that, ignoring leading whitespace and an optional `✗ `, begins with one of the texts. A line
 * that only contains one is not a match.
 */
export function missingPrerequisite(output: string): string | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim().replace(/^✗ /, '')
    if (PREREQUISITE_LINES.some((start) => line.startsWith(start))) return line
  }
  return null
}

/** The `output` of the block for a test command that could not run on this machine. */
export function prerequisiteBlockOutput(output: string): string {
  return [
    'the test command could not run: this machine lacks something it needs',
    output.slice(-BLOCK_CHARS),
    'Fix this machine as the output says, for example start Docker or install Chromium, then Resume. Resume runs the command again as it is.',
  ].join('\n')
}
