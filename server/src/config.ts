import { homedir } from 'node:os'
import { boardHome } from '@board/platform'
import { DEFAULT_GITHUB_API_URL } from './modules/github/client.js'

export interface Config {
  databaseUrl: string
  port: number
  /** Always loopback: the board has no sign-in, so it must not be reachable from a network. */
  host: string
  /** Host names a request may be addressed to. Anything else is a DNS-rebinding attempt. */
  allowedHosts: string[]
  /** Shared with the runner; authenticates claim and heartbeat. */
  runnerKey: string
  logLevel: string
  prPollMs: number
  /** How long a claim waits for work before answering empty. */
  claimWaitMs: number
  /** How often the sweeper looks for lost runners and unanswered questions. */
  sweepMs: number
  /**
   * Resume a run blocked by a usage limit once the limit has reset. Absent means off; set by
   * RESUME_AT_RESET.
   */
  resumeAtReset?: boolean
  /** The `gh` the server starts, as `GH_BIN` gives it (the runner reads the same variable). */
  ghBin: string
  /** GitHub's REST API (`GITHUB_API_URL`, which the runner reads too). */
  githubApiUrl?: string
  /** The key saved tokens are encrypted with (`SECRETS_KEY`); unset, no token can be saved. */
  secretsKey?: Buffer
  /** `local`: one owner, no sign-in. `hosted`: each person signs in and sees their projects. */
  authMode: 'local' | 'hosted'
  /** The board's home (`BOARD_HOME`, else `~/.aidp`); a kept clone is `<home>/repos/<KEY>`. */
  home: string
  /** Where a clone comes from: `<cloneBase>/<github_repo>.git` (`GIT_CLONE_BASE`). */
  cloneBase: string
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim()
  if (value === undefined || value === '') {
    throw new Error(`Invalid configuration: ${key} is required`)
  }
  return value
}

function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid configuration: ${key} must be a positive integer, got "${raw}"`)
  }
  return value
}

function optionalBoolean(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === '') return false
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`Invalid configuration: ${key} must be true or false, got "${raw}"`)
}

function authMode(env: NodeJS.ProcessEnv): 'local' | 'hosted' {
  const raw = env.AUTH_MODE?.trim()
  if (raw === undefined || raw === '' || raw === 'local') return 'local'
  if (raw === 'hosted') return 'hosted'
  throw new Error('Invalid configuration: AUTH_MODE must be local or hosted')
}

/** The base every clone URL starts from; no trailing slash. */
export function cloneBase(env: NodeJS.ProcessEnv): string {
  const raw = env.GIT_CLONE_BASE?.trim()
  return (raw === undefined || raw === '' ? 'https://github.com' : raw).replace(/\/+$/, '')
}

function secretsKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  const raw = env.SECRETS_KEY?.trim()
  if (raw === undefined || raw === '') return undefined
  const key = Buffer.from(raw, 'base64')
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(raw) || key.length !== 32) {
    throw new Error('Invalid configuration: SECRETS_KEY must be 32 bytes in base64')
  }
  return key
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const runnerKey = required(env, 'RUNNER_KEY')
  if (runnerKey.length < 32) {
    throw new Error('Invalid configuration: RUNNER_KEY must be at least 32 characters')
  }

  const allowedHosts = (env.ALLOWED_HOSTS ?? 'localhost,127.0.0.1')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== '')
  if (allowedHosts.length === 0) {
    throw new Error('Invalid configuration: ALLOWED_HOSTS names no host')
  }

  const key = secretsKey(env)

  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    port: positiveInt(env, 'PORT', 4100),
    host: '127.0.0.1',
    allowedHosts,
    runnerKey,
    logLevel: env.LOG_LEVEL?.trim() || 'info',
    prPollMs: positiveInt(env, 'PR_POLL_MS', 180_000),
    claimWaitMs: positiveInt(env, 'CLAIM_WAIT_MS', 30_000),
    sweepMs: positiveInt(env, 'SWEEP_MS', 60_000),
    resumeAtReset: optionalBoolean(env, 'RESUME_AT_RESET'),
    ghBin: env.GH_BIN?.trim() || 'gh',
    githubApiUrl: env.GITHUB_API_URL?.trim() || DEFAULT_GITHUB_API_URL,
    ...(key === undefined ? {} : { secretsKey: key }),
    authMode: authMode(env),
    home: boardHome(env, homedir()),
    cloneBase: cloneBase(env),
  }
}
