import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { childEnv, unattendedEnv } from './child-env.js'
import { NO_PROMPT } from './git-remote.js'

const TIMEOUT_MS = 10_000
const ARGS = [...NO_PROMPT, 'credential', 'fill']

export type CredentialRun = (
  args: string[],
  options: { input: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number; stdout: string }>

/** A password git holds for github.com, asked for under this owner, or null. */
export type CredentialLookup = (owner: string) => Promise<string | null>

const runGit: CredentialRun = (args, { input, env, timeoutMs }) =>
  new Promise((resolve, reject) => {
    // Outside any repository, so no checkout's own configuration is read.
    const child = spawn('git', args, {
      cwd: tmpdir(),
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let stdout = ''
    // Settled on the limit itself: a helper git started may keep the pipe open after it.
    const timer = setTimeout(() => {
      child.kill()
      child.stdout.destroy()
      reject(new Error('git credential fill timed out'))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stdin.on('error', () => undefined)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout })
    })
    child.stdin.end(input)
  })

/** Asks `git credential fill` under each username in turn (`''` is none) for a password. */
function lookup(
  usernames: (owner: string) => string[],
  options: { run?: CredentialRun; env?: NodeJS.ProcessEnv },
): CredentialLookup {
  const run = options.run ?? runGit
  return async (owner) => {
    const env = unattendedEnv(childEnv(options.env ?? process.env))
    for (const username of usernames(owner)) {
      try {
        const line = username === '' ? '' : `username=${username}\n`
        const out = await run(ARGS, {
          input: `protocol=https\nhost=github.com\n${line}\n`,
          env,
          timeoutMs: TIMEOUT_MS,
        })
        const password = /^password=(.+)$/m.exec(out.stdout)?.[1]?.trim()
        if (out.code === 0 && password !== undefined) return password
      } catch {
        // No git, or no answer in time: no credential. Its output is never reported.
        return null
      }
    }
    return null
  }
}

/** The pull-request token: git's credential for the owner, else the one without a username. */
export function gitCredentialLookup(
  options: { run?: CredentialRun; env?: NodeJS.ProcessEnv } = {},
): CredentialLookup {
  return lookup((owner) => [owner, ''], options)
}

/**
 * Whether git holds an account under the owner's own name, for the runner's push and fetch. With
 * no lookup without a name: another account's password must not count as the owner's.
 */
export function gitAccountLookup(
  options: { run?: CredentialRun; env?: NodeJS.ProcessEnv } = {},
): CredentialLookup {
  return lookup((owner) => [owner], options)
}

/**
 * How the runner reaches a project's repository: `BOARD_GITHUB_TOKEN`, else git's credential for
 * the repository's owner, else the `gh` found at start. Null when there is none of them.
 */
export async function githubSource(
  repo: string,
  from: { env: NodeJS.ProcessEnv; credential: CredentialLookup; gh: string | null },
): Promise<{ token: string } | { gh: string } | null> {
  const set = from.env.BOARD_GITHUB_TOKEN?.trim()
  if (set !== undefined && set !== '') return { token: set }
  const held = await from.credential(repo.split('/')[0] ?? '')
  if (held !== null) return { token: held }
  return from.gh === null ? null : { gh: from.gh }
}
