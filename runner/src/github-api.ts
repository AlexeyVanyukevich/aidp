import { GitError } from './git.js'

const DEFAULT_API_URL = 'https://api.github.com'
const API_VERSION = '2022-11-28'
const TIMEOUT_MS = 30_000

export type PullRequestState = 'OPEN' | 'MERGED' | 'CLOSED'

interface Answer {
  number: number
  html_url: string
  state: string
  merged?: boolean
  head: { repo?: { full_name: string } | null }
}

const REPO = String.raw`/repos/[^/?]+/[^/?]+`
const only = (pattern: string) => new RegExp(`^${REPO}${pattern}$`)
const keys = (body: unknown) => Object.keys((body ?? {}) as object).join()

/** Every call the runner makes: it opens and reads pull requests, never merges or closes one. */
const ALLOWED: readonly { method: string; path: RegExp; body?: (body: unknown) => boolean }[] = [
  { method: 'GET', path: only(String.raw`/pulls/\d+`) },
  { method: 'GET', path: only(String.raw`/pulls\?state=open&head=[^&]+`) },
  {
    method: 'POST',
    path: only('/pulls'),
    body: (body) => keys(body) === 'title,head,base,body',
  },
  { method: 'PATCH', path: only(String.raw`/pulls/\d+`), body: (body) => keys(body) === 'body' },
]

export interface GithubApiOptions {
  apiUrl?: string | undefined
  fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined
}

export function createGithubApi(options: GithubApiOptions = {}) {
  const base = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '')
  const send = options.fetch ?? fetch

  /** A refusal or no answer is a `GitError` naming `command`, never holding the token. */
  async function request(
    token: string,
    command: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const allowed = ALLOWED.some(
      (call) => call.method === method && call.path.test(path) && (call.body?.(body) ?? true),
    )
    if (!allowed || path.includes('/../'))
      throw new GitError(command, `the board does not call ${method} ${path}`)
    let response: Response
    let text: string
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': API_VERSION,
          'User-Agent': 'aidp-board',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      text = await response.text()
    } catch (error) {
      // The reason may quote a header, so only its kind is kept.
      const kind = error instanceof Error ? error.name : 'Error'
      throw new GitError(command, `could not reach GitHub (${kind})`)
    }
    let parsed: unknown
    try {
      parsed = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const message = (parsed as { message?: unknown } | undefined)?.message
      const said = typeof message === 'string' ? message : `GitHub answered ${response.status}`
      throw new GitError(command, said.split(token).join('***'))
    }
    return parsed
  }

  return {
    request,

    async state(token: string, repo: string, number: number): Promise<PullRequestState> {
      const pull = (await request(
        token,
        'pr view',
        'GET',
        `/repos/${repo}/pulls/${number}`,
      )) as Answer
      if (pull.merged === true) return 'MERGED'
      return pull.state === 'closed' ? 'CLOSED' : 'OPEN'
    },

    async editBody(token: string, repo: string, number: number, body: string): Promise<void> {
      await request(token, 'pr edit', 'PATCH', `/repos/${repo}/pulls/${number}`, { body })
    },

    async create(
      token: string,
      repo: string,
      pull: { title: string; head: string; base: string; body: string },
    ): Promise<{ number: number; url: string }> {
      const made = (await request(token, 'pr create', 'POST', `/repos/${repo}/pulls`, {
        title: pull.title,
        head: pull.head,
        base: pull.base,
        body: pull.body,
      })) as Answer
      return { number: made.number, url: made.html_url }
    },

    /** The open pull request of the repository's own branch; a fork's is not it. */
    async findOpen(
      token: string,
      repo: string,
      branch: string,
    ): Promise<{ number: number; url: string } | null> {
      const owner = repo.split('/')[0] ?? ''
      const listed = (await request(
        token,
        'pr list',
        'GET',
        `/repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`,
      )) as Answer[]
      const own = listed.find(
        (pull) => pull.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
      )
      return own === undefined ? null : { number: own.number, url: own.html_url }
    },
  }
}
