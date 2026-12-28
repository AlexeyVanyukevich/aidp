import { homedir, hostname } from 'node:os'
import { boardHome } from '@board/platform'
import { DEFAULT_GITHUB_API_URL } from './modules/github/client.js'

export interface Config {
  databaseUrl: string
  port: number
  /**
   * Loopback unless `HOST` says otherwise, which a hosted board with an https `PUBLIC_URL` alone
   * may do: without sign-in the board must not be reachable from a network.
   */
  host: string
  /** Host names a request may be addressed to. Anything else is a DNS-rebinding attempt. */
  allowedHosts: string[]
  /**
   * Shared with the runner; authenticates claim and heartbeat. Empty on a `hosted` board, which
   * takes only the keys of registered runners.
   */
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
  /** The board's public address (`PUBLIC_URL`), without a trailing slash. */
  publicUrl?: string
  /** Trust one proxy hop's forwarded address (`TRUST_PROXY`). */
  trustProxy?: boolean
  /** The OpenID Connect provider, when every `OIDC_*` variable is set. */
  oidc?: { issuer: string; clientId: string; clientSecret: string; name: string }
  /** The GitHub sign-in, when its client id and secret are set. */
  github?: { clientId: string; clientSecret: string; url: string }
  /** `local`: one owner, no sign-in. `hosted`: each person signs in and sees their projects. */
  authMode: 'local' | 'hosted'
  /** The board's home (`BOARD_HOME`, else `~/.aidp`); a kept clone is `<home>/repos/<KEY>`. */
  home: string
  /** The machine this server answers for (`MACHINE_ID`, else the host name). */
  machineId: string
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

/** The key a local board shares with its runner. */
function sharedKey(env: NodeJS.ProcessEnv): string {
  const key = required(env, 'RUNNER_KEY')
  if (key.length < 32) {
    throw new Error('Invalid configuration: RUNNER_KEY must be at least 32 characters')
  }
  return key
}

const LOOPBACK = ['127.0.0.1', '::1', 'localhost', '[::1]']

function publicUrl(env: NodeJS.ProcessEnv): URL | undefined {
  const raw = env.PUBLIC_URL?.trim()
  if (raw === undefined || raw === '') return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Invalid configuration: PUBLIC_URL is not an absolute URL, got "${raw}"`)
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      'Invalid configuration: PUBLIC_URL must be an http or https address with no path, query or fragment',
    )
  }
  return url
}

function value(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

/** A provider's variables: all set or none; the first missing one is named. */
function group(env: NodeJS.ProcessEnv, keys: string[]): string[] | undefined {
  const values = keys.map((key) => value(env, key))
  if (values.every((v) => v === undefined)) return undefined
  const missing = keys.find((_key, index) => values[index] === undefined)
  if (missing !== undefined) throw new Error(`Invalid configuration: ${missing} is required`)
  return values as string[]
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const allowedHosts = (env.ALLOWED_HOSTS ?? 'localhost,127.0.0.1')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== '')
  if (allowedHosts.length === 0) {
    throw new Error('Invalid configuration: ALLOWED_HOSTS names no host')
  }

  const key = secretsKey(env)
  const mode = authMode(env)
  const runnerKey = mode === 'local' ? sharedKey(env) : ''
  const pub = publicUrl(env)
  if (pub !== undefined && !allowedHosts.includes(pub.hostname.toLowerCase())) {
    allowedHosts.push(pub.hostname.toLowerCase())
  }
  const host = value(env, 'HOST') ?? '127.0.0.1'
  if (!LOOPBACK.includes(host.toLowerCase())) {
    if (mode !== 'hosted') {
      throw new Error('Invalid configuration: HOST outside loopback needs AUTH_MODE=hosted')
    }
    if (pub?.protocol !== 'https:') {
      throw new Error('Invalid configuration: HOST outside loopback needs an https PUBLIC_URL')
    }
  }
  const oidcSet = group(env, ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'])
  const githubSet = group(env, ['GITHUB_OAUTH_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_SECRET'])
  if (oidcSet !== undefined || githubSet !== undefined) {
    if (mode !== 'hosted') {
      throw new Error('Invalid configuration: a sign-in provider needs AUTH_MODE=hosted')
    }
    if (pub === undefined) {
      throw new Error('Invalid configuration: a sign-in provider needs PUBLIC_URL')
    }
  }
  let oidc: Config['oidc']
  if (oidcSet !== undefined) {
    const [issuer, clientId, clientSecret] = oidcSet as [string, string, string]
    let issuerUrl: URL
    try {
      issuerUrl = new URL(issuer)
    } catch {
      throw new Error('Invalid configuration: OIDC_ISSUER is not an absolute URL')
    }
    const secure =
      issuerUrl.protocol === 'https:' ||
      (issuerUrl.protocol === 'http:' && LOOPBACK.includes(issuerUrl.hostname))
    if (!secure) {
      throw new Error('Invalid configuration: OIDC_ISSUER must be https, or http on loopback')
    }
    oidc = { issuer, clientId, clientSecret, name: value(env, 'OIDC_NAME') ?? 'OpenID Connect' }
  }
  const github: Config['github'] =
    githubSet === undefined
      ? undefined
      : {
          clientId: githubSet[0]!,
          clientSecret: githubSet[1]!,
          url: (value(env, 'GITHUB_OAUTH_URL') ?? 'https://github.com').replace(/\/+$/, ''),
        }

  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    port: positiveInt(env, 'PORT', 4100),
    host,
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
    ...(pub === undefined ? {} : { publicUrl: pub.origin }),
    trustProxy: optionalBoolean(env, 'TRUST_PROXY'),
    ...(oidc === undefined ? {} : { oidc }),
    ...(github === undefined ? {} : { github }),
    authMode: mode,
    home: boardHome(env, homedir()),
    machineId: env.MACHINE_ID?.trim() || hostname(),
    cloneBase: cloneBase(env),
  }
}
