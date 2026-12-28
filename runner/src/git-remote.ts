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
