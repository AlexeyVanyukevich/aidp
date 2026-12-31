import { homedir, hostname } from 'node:os'
import { ConfigurationError, isLoopbackHost, runnerHome } from '@board/platform'

export interface RunnerConfig {
  boardUrl: string
  runnerKey: string
  runnerId: string
  claudeBin: string
  /**
   * `GH_BIN` as set, or null when it is unset or empty: the runner may then start without the
   * GitHub CLI (AIDP-298). After the start check, the program found, or null when there is none.
   */
  ghBin: string | null
  /** `GITHUB_API_URL` when set: GitHub's REST API, or one compatible with it. */
  githubApiUrl?: string
  /**
   * The shell that runs a project's setup and test commands, found once at start: `sh`, or Git
   * for Windows' bash on Windows. Absent, each command finds it when it runs.
   */
  projectShell?: string
  /** Worktrees and run directories live here, outside every repository. */
  home: string
  claimWaitMs: number
  /** The wait before each in-place retry of a refused process; its length is the number of retries. */
  retryWaitsMs: readonly number[]
  heartbeatMs: number
  /** How long a paused process has to end its turn before the runner ends it. */
  pauseGraceMs: number
  /** How long a process has after the interrupt before its tree is ended. */
  stopGraceMs: number
  /** How often a running process's directory is checked for the paused marker. */
  markerPollMs: number
}

/**
 * What the board says before each piece of work, held for all of it: the settings the owner
 * chooses in the app, which are no longer environment variables.
 */
export interface WorkSettings {
  /** A Build session whose context reaches this ends at its next clean commit. */
  contextCeilingTokens: number
  /** The key of the board's own project; a run on any other project is a managed project's. */
  boardProjectKey: string
  /** Whether a Claude Code newer than the tested series may carry this work. */
  allowUntested: boolean
}

/** The configuration a piece of work is carried with: the start's, and the board's settings. */
export type WorkConfig = RunnerConfig & WorkSettings

/**
 * A refusal of the start configuration: the daemon reports it in one line and exits 1. It lives in
 * `@board/platform`, whose helpers throw it, so the daemon's check matches what they throw.
 */
export { ConfigurationError }

function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0)
    throw new ConfigurationError(`Invalid configuration: ${key} must be a positive integer`)
  return value
}

function positiveInts(env: NodeJS.ProcessEnv, key: string, fallback: number[]): number[] {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === '') return fallback
  // An empty entry reads as 0, which is refused with the rest.
  const values = raw.split(',').map((entry) => Number(entry.trim()))
  if (!values.every((value) => Number.isInteger(value) && value > 0))
    throw new ConfigurationError(
      `Invalid configuration: ${key} must be a comma-separated list of positive integers`,
    )
  return values
}

/** Plain http would carry the runner's key in the clear to any board but this machine's. */
function boardUrl(env: NodeJS.ProcessEnv): string {
  const url = (env.BOARD_URL?.trim() || 'http://127.0.0.1:4100').replace(/\/+$/, '')
  if (!URL.canParse(url))
    throw new ConfigurationError('Invalid configuration: BOARD_URL is not a URL')
  const { protocol, hostname } = new URL(url)
  if (protocol !== 'https:' && !isLoopbackHost(hostname))
    throw new ConfigurationError(
      'Invalid configuration: BOARD_URL must be https unless the board is on this machine',
    )
  return url
}

export function loadRunnerConfig(env: NodeJS.ProcessEnv): RunnerConfig {
  const runnerKey = env.RUNNER_KEY?.trim()
  if (runnerKey === undefined || runnerKey === '')
    throw new ConfigurationError('Invalid configuration: RUNNER_KEY is required')
  return {
    boardUrl: boardUrl(env),
    runnerKey,
    runnerId: env.RUNNER_ID?.trim() || hostname(),
    claudeBin: env.CLAUDE_BIN?.trim() || 'claude',
    ghBin: env.GH_BIN?.trim() || null,
    ...(env.GITHUB_API_URL?.trim() ? { githubApiUrl: env.GITHUB_API_URL.trim() } : {}),
    home: runnerHome(env, homedir()),
    claimWaitMs: positiveInt(env, 'CLAIM_WAIT_MS', 30_000),
    retryWaitsMs: positiveInts(env, 'RETRY_WAITS_MS', [60_000, 300_000, 900_000]),
    heartbeatMs: positiveInt(env, 'HEARTBEAT_MS', 30_000),
    pauseGraceMs: positiveInt(env, 'PAUSE_GRACE_MS', 60_000),
    stopGraceMs: positiveInt(env, 'STOP_GRACE_MS', 10_000),
    markerPollMs: positiveInt(env, 'MARKER_POLL_MS', 500),
  }
}
