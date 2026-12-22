import { execFile } from 'node:child_process'
import { ConfigurationError } from './config.js'

/**
 * The oldest Claude Code the runner starts with: the first whose command hooks take
 * `onFailure: "block"`, which keeps the guard closed when its hook cannot even start.
 */
export const MIN_CLAUDE_VERSION = '2.1.295'

/**
 * The series of Claude Code the board has been run on: a version whose major and minor numbers are
 * greater is untested. Raised only after the board has run on the new series.
 */
export const TESTED_CLAUDE_SERIES = '2.1'

/** What running the binary came to; `error` when it could not be started at all. */
export interface VersionAnswer {
  status: number | null
  stdout: string
  error?: string
}

/** Runs `file` with `args`, stopping it when `signal` aborts. Never rejects. */
export type VersionRun = (
  file: string,
  args: string[],
  signal: AbortSignal,
) => Promise<VersionAnswer>

export const realVersionRun: VersionRun = (file, args, signal) =>
  new Promise((resolve) => {
    execFile(file, args, { signal, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (error === null) {
        resolve({ status: 0, stdout })
        return
      }
      const code = (error as NodeJS.ErrnoException).code
      if (typeof code === 'number') resolve({ status: code, stdout })
      else if (signal.aborted) resolve({ status: null, stdout })
      else resolve({ status: null, stdout, error: error.message })
    })
  })

function parse(text: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(text.trim())
  return match === null ? null : match.slice(1).map(Number)
}

function atLeast(found: number[], minimum: number[]): boolean {
  for (let i = 0; i < minimum.length; i++) {
    const a = found[i] ?? 0
    const b = minimum[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/** Whether `text` is a version newer than the tested series; text that is not a version is not. */
export function isUntestedClaudeVersion(text: string): boolean {
  const found = parse(text)
  if (found === null) return false
  const series = (TESTED_CLAUDE_SERIES.split('.').map(Number) as number[]).slice(0, 2)
  const a = found[0] ?? 0
  const b = found[1] ?? 0
  const [major = 0, minor = 0] = series
  return a !== major ? a > major : b > minor
}

/**
 * Runs `claude --version` once and refuses, as a configuration error, a version below the minimum,
 * an answer that is not a version, a failed start, a non-zero exit, or no answer in time.
 */
export async function checkClaudeVersion(
  bin: string,
  options: { run?: VersionRun; timeoutMs?: number; allowUntested?: boolean } = {},
): Promise<string | undefined> {
  const run = options.run ?? realVersionRun
  const timeoutMs = options.timeoutMs ?? 10_000
  function refuse(reason: string): never {
    throw new ConfigurationError(
      `CLAUDE_BIN=${bin}: ${reason}; the runner needs Claude Code ${MIN_CLAUDE_VERSION} or later, so its guard hook can fail closed: update it with \`claude update\``,
    )
  }
  const stop = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    stop.abort()
  }, timeoutMs)
  let answer: VersionAnswer
  try {
    answer = await run(bin, ['--version'], stop.signal)
  } finally {
    clearTimeout(timer)
  }
  if (timedOut) refuse(`--version did not answer within ${timeoutMs / 1000} s`)
  if (answer.error !== undefined) refuse(`--version could not be run: ${answer.error}`)
  if (answer.status !== 0) refuse(`--version exited ${String(answer.status)}`)
  const found = parse(answer.stdout)
  const first = answer.stdout.trim().split('\n')[0] ?? ''
  if (found === null) refuse(`--version answered "${first}", which is not a version`)
  const minimum = parse(MIN_CLAUDE_VERSION) ?? []
  if (!atLeast(found, minimum)) refuse(`Claude Code ${found.join('.')} is too old`)
  if (isUntestedClaudeVersion(answer.stdout)) {
    const version = found.join('.')
    if (options.allowUntested !== true) {
      throw new ConfigurationError(
        `CLAUDE_BIN=${bin}: Claude Code ${version} is newer than the tested series ${TESTED_CLAUDE_SERIES}; install a ${TESTED_CLAUDE_SERIES} version, or set CLAUDE_ALLOW_UNTESTED=true to start anyway`,
      )
    }
    return `Claude Code ${version} is newer than the tested series ${TESTED_CLAUDE_SERIES}; starting because CLAUDE_ALLOW_UNTESTED=true allows it`
  }
  return undefined
}
