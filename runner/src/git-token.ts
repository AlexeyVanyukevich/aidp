import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { childEnv } from './child-env.js'

const TIMEOUT_MS = 10_000
const ARGS = ['-c', 'core.askPass=', '-c', 'credential.interactive=false', 'credential', 'fill']
/** A prompt an editor's terminal would open, and a secret `childEnv` leaves: git needs neither. */
const DROPPED = ['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'SECRETS_KEY']

export type CredentialRun = (
  args: string[],
  options: { input: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number; stdout: string }>

/** The password git holds for github.com under this owner, or without a username, or null. */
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

export function gitCredentialLookup(
  options: { run?: CredentialRun; env?: NodeJS.ProcessEnv } = {},
): CredentialLookup {
  const run = options.run ?? runGit
  return async (owner) => {
    const env = childEnv(options.env ?? process.env)
    for (const name of Object.keys(env)) if (DROPPED.includes(name.toUpperCase())) delete env[name]
    env.GIT_TERMINAL_PROMPT = '0'
    env.GCM_INTERACTIVE = 'never'
    for (const username of [`username=${owner}\n`, '']) {
      try {
        const out = await run(ARGS, {
          input: `protocol=https\nhost=github.com\n${username}\n`,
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
