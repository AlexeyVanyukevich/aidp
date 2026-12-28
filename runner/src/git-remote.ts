/** What tells git itself never to prompt; `unattendedEnv` tells the rest. */
export const NO_PROMPT: readonly string[] = [
  '-c',
  'core.askPass=',
  '-c',
  'credential.interactive=false',
]

/** A repository on github.com over HTTPS, as a remote's URL names it. */
export interface GithubRemote {
  url: string
  owner: string
  repo: string
  /** The account the URL names, or `''`. */
  user: string
}

/** `https://github.com/<owner>/<repo>` read from a remote's URL; null for any other remote. */
export function githubRemote(url: string): GithubRemote | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.host !== 'github.com') return null
    const [, owner, repo, ...rest] = parsed.pathname.replace(/\/+$/, '').split('/')
    if (!owner || !repo || rest.length > 0) return null
    return {
      url,
      owner,
      repo: repo.replace(/\.git$/, ''),
      user: decodeURIComponent(parsed.username),
    }
  } catch {
    // Not a URL, such as `git@github.com:owner/repo.git`.
    return null
  }
}

/** What git, its credential manager and GitHub say when a sign-in fails, in lower case. */
const SIGN_IN_FAILURES = [
  'user interactivity has been disabled',
  'terminal prompts disabled',
  'unable to get password from user',
  'could not read username',
  'could not read password',
  'authentication failed',
  'invalid username or password',
  'denied to',
  'returned error: 401',
  'returned error: 403',
  'repository not found',
  'write access to repository not granted',
]

/** A URL's user that is a token, which is never printed. */
const TOKEN = /^(gh[pousr]_|github_pat_)|^[0-9a-f]{40}$/i

/**
 * What the runner adds to a failed command's output when it could not sign in: nothing for any
 * other failure. `account` is the name git was given by the URL, its configuration or the runner;
 * `dir` is where the account is to be named, or null for the global configuration.
 */
export function signInExplanation(
  output: string,
  remote: GithubRemote,
  account: string,
  dir: string | null,
): string[] {
  const said = output.toLowerCase()
  if (!SIGN_IN_FAILURES.some((text) => said.includes(text))) return []
  const named = account === '' || TOKEN.test(account) ? 'none named' : account
  const where = dir === null ? 'git config --global' : `git -C "${dir}" config`
  return [
    `git could not sign in to GitHub for ${remote.owner}/${remote.repo} (account: ${named}).`,
    remote.user === ''
      ? `Name an account that can reach it, then try again: ${where} credential.https://github.com.username <account>`
      : 'The remote URL names the account: change the URL, then try again.',
    'A first sign-in cannot happen inside a run: run the failed command once in a terminal.',
  ]
}
