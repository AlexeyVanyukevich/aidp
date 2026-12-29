import { childEnv } from './child-env.js'
import { StartFailure } from './phases/process.js'

/** The command of the start failure a sign-in that cannot be settled makes. */
export const SIGN_IN_COMMAND = 'Claude sign-in'

/** The names an account's environment drops: any of them would beat or confuse the account's token. */
const SIGN_IN_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']

/**
 * The environment of a Claude Code process signed in with an account: `childEnv` of the runner's
 * own, without the credentials it may hold (names compared ignoring case, as on Windows), and
 * with the account's token as `CLAUDE_CODE_OAUTH_TOKEN`.
 */
export function accountEnv(
  env: NodeJS.ProcessEnv,
  token: string,
  options: { checkout?: string; platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(childEnv(env, options))) {
    if (!SIGN_IN_NAMES.includes(name.toUpperCase())) result[name] = value
  }
  result.CLAUDE_CODE_OAUTH_TOKEN = token
  return result
}

/** The board's answer to `POST /api/runner/claude-sign-in`. */
export type SignInAnswer =
  | { approach: 'machine' }
  | { approach: 'unset' }
  | { approach: 'account'; account: string; token: string }
  | { approach: 'unavailable'; account: string; reason: string }

/** What a process signs in with: the machine's login, or an account's token. */
export type SignInChoice =
  { account: 'machine'; token?: undefined } | { account: string; token: string }

export const unsetText = (key: string) =>
  `Claude sign-in is not chosen for ${key}. Choose how Claude signs in on the project's Settings page, then Resume.`
export const unavailableText = (account: string, reason: string) =>
  `The token of the Claude account ${account} cannot be read (${reason}). Replace it on the board's Settings page, then Resume.`
export const unknownText = (key: string) =>
  `The board could not say how Claude signs in for ${key}. Resume tries again.`
export const ISOLATED_NEEDS_ACCOUNT_TEXT =
  "An isolated run needs a Claude account: choose one on the project's Settings page, then Resume."

/** What the runner asks of the board to settle a sign-in. */
export interface SignInSource {
  /** Whether the board has Claude accounts: undefined while it has never said. */
  claudeAccounts(): Promise<boolean | undefined>
  claudeSignIn(project: string): Promise<SignInAnswer>
}

export type SignIn = (request: {
  project: string | null
  isolated: boolean
}) => Promise<SignInChoice>

/**
 * How a process signs in, asked before each process and never kept. Throws a start failure when
 * it cannot be settled: nothing else signs the process in.
 */
export function signInOf(source: SignInSource): SignIn {
  return async ({ project, isolated }) => {
    const accounts = await source.claudeAccounts()
    const key = project ?? 'this work'
    if (accounts === undefined) throw new StartFailure(SIGN_IN_COMMAND, unknownText(key))
    // A hosted board has no accounts: a process uses the runner's own login or token.
    if (!accounts) return { account: 'machine' }
    if (project === null) throw new StartFailure(SIGN_IN_COMMAND, unknownText(key))
    let answer: SignInAnswer
    try {
      answer = await source.claudeSignIn(project)
    } catch {
      throw new StartFailure(SIGN_IN_COMMAND, unknownText(key))
    }
    switch (answer.approach) {
      case 'machine':
        if (isolated) throw new StartFailure(SIGN_IN_COMMAND, ISOLATED_NEEDS_ACCOUNT_TEXT)
        return { account: 'machine' }
      case 'account':
        return { account: answer.account, token: answer.token }
      case 'unavailable':
        throw new StartFailure(SIGN_IN_COMMAND, unavailableText(answer.account, answer.reason))
      default:
        throw new StartFailure(SIGN_IN_COMMAND, unsetText(key))
    }
  }
}
