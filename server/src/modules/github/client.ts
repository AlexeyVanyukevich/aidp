export const DEFAULT_GITHUB_API_URL = 'https://api.github.com'

const API_VERSION = '2022-11-28'
const TIMEOUT_MS = 30_000
const PAGE = 100

export type PullRequestState = 'OPEN' | 'MERGED' | 'CLOSED'

export interface PullRequest {
  number: number
  url: string
  state: PullRequestState
  /** The head branch. */
  branch: string
  /** False when the head is a branch of a fork. */
  sameRepository: boolean
}

/** Where a pull request stands, with GitHub's time once it is over. */
export type PullResult = { state: 'OPEN' } | { state: 'MERGED' | 'CLOSED'; at: Date }

export interface PullRequestFile {
  path: string
  additions: number
  deletions: number
}

/** GitHub refused, or did not answer. `status` is null when there was no answer. */
export class GithubError extends Error {
  constructor(
    message: string,
    readonly command: string,
    readonly status: number | null,
  ) {
    super(message)
    this.name = 'GithubError'
  }
}

/** A pull request that is over with no time of it is a failed read, never a result. */
export function pullResultOf(
  state: PullRequestState,
  mergedAt: string | null | undefined,
  closedAt: string | null | undefined,
): PullResult {
  if (state === 'OPEN') return { state }
  const at = state === 'MERGED' ? mergedAt : closedAt
  if (at === undefined || at === null || Number.isNaN(Date.parse(at)))
    throw new GithubError('GitHub gave no time for the pull request', 'pr view', null)
  return { state, at: new Date(at) }
}

const REPO = String.raw`/repos/[^/?]+/[^/?]+`
const only = (pattern: string) => new RegExp(`^${REPO}${pattern}$`)

/** Every call the board makes. Anything else is refused before it is sent. */
const ALLOWED: readonly { method: string; path: RegExp; body?: (body: unknown) => boolean }[] = [
  { method: 'GET', path: only('') },
  { method: 'GET', path: only(String.raw`/pulls/\d+`) },
  { method: 'GET', path: only(String.raw`/pulls/\d+/files\?per_page=100&page=\d+`) },
  { method: 'GET', path: only(String.raw`/pulls\?state=open&head=[^&]+`) },
  { method: 'PUT', path: only(String.raw`/pulls/\d+/merge`) },
  { method: 'DELETE', path: only(String.raw`/git/refs/heads/[^?]+`) },
  {
    method: 'PATCH',
    path: only(String.raw`/pulls/\d+`),
    body: (body) => JSON.stringify(body) === '{"state":"closed"}',
  },
]

interface Answer {
  number: number
  html_url: string
  state: string
  merged?: boolean
  merged_at?: string | null
  closed_at?: string | null
  head: { ref: string; repo?: { full_name: string } | null }
}

const pullRequestOf = (repo: string, answer: Answer): PullRequest => ({
  number: answer.number,
  url: answer.html_url,
  state:
    answer.merged === true || (answer.merged_at ?? null) !== null
      ? 'MERGED'
      : answer.state === 'closed'
        ? 'CLOSED'
        : 'OPEN',
  branch: answer.head.ref,
  sameRepository: answer.head.repo?.full_name?.toLowerCase() === repo.toLowerCase(),
})

export interface GithubClientOptions {
  baseUrl?: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  warn?: (line: string) => void
}

export function createGithubClient(options: GithubClientOptions = {}) {
  const base = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  const send = options.fetch ?? fetch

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
      throw new Error(`the board does not call ${method} ${path}`)
    // Nothing that leaves here may hold the token.
    const clean = (text: string) => text.split(token).join('***')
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
      throw new GithubError(`could not reach GitHub (${kind})`, command, null)
    }
    let parsed: unknown
    try {
      parsed = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const message = (parsed as { message?: unknown } | undefined)?.message
      throw new GithubError(
        clean(typeof message === 'string' ? message : `GitHub answered ${response.status}`),
        command,
        response.status,
      )
    }
    return parsed
  }

  async function readPullRequest(
    token: string,
    repo: string,
    number: number,
  ): Promise<PullRequest | undefined> {
    try {
      const answer = await request(token, 'pr view', 'GET', `/repos/${repo}/pulls/${number}`)
      return pullRequestOf(repo, answer as Answer)
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return undefined
      throw error
    }
  }

  return {
    request,
    readPullRequest,

    /** Unlike `readPullRequest`, a missing pull request is an error here. */
    async readResult(token: string, repo: string, number: number): Promise<PullResult> {
      const answer = await request(token, 'pr view', 'GET', `/repos/${repo}/pulls/${number}`)
      const { merged_at, closed_at } = answer as Answer
      const { state } = pullRequestOf(repo, answer as Answer)
      return pullResultOf(state, merged_at, closed_at)
    },

    async listFiles(token: string, repo: string, number: number): Promise<PullRequestFile[]> {
      const files: PullRequestFile[] = []
      for (let page = 1; ; page++) {
        const batch = (await request(
          token,
          'pr view',
          'GET',
          `/repos/${repo}/pulls/${number}/files?per_page=${PAGE}&page=${page}`,
        )) as { filename: string; additions: number; deletions: number }[]
        for (const file of batch)
          files.push({ path: file.filename, additions: file.additions, deletions: file.deletions })
        if (batch.length < PAGE) return files
      }
    },

    async listOpen(token: string, repo: string, branch: string): Promise<PullRequest[]> {
      const owner = repo.split('/')[0] ?? ''
      const answer = (await request(
        token,
        'pr list',
        'GET',
        `/repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`,
      )) as Answer[]
      return answer.map((pull) => pullRequestOf(repo, pull))
    },

    async readRepository(token: string, repo: string): Promise<void> {
      await request(token, 'repo view', 'GET', `/repos/${repo}`)
    },

    /** Rebases the pull request in at `sha`, then deletes its branch. */
    async merge(token: string, repo: string, number: number, sha: string): Promise<void> {
      const pull = await readPullRequest(token, repo, number)
      await request(token, 'pr merge', 'PUT', `/repos/${repo}/pulls/${number}/merge`, {
        merge_method: 'rebase',
        sha,
      })
      // A fork's branch is not this repository's to delete.
      if (pull === undefined || !pull.sameRepository) return
      const ref = pull.branch.split('/').map(encodeURIComponent).join('/')
      try {
        await request(token, 'pr merge', 'DELETE', `/repos/${repo}/git/refs/heads/${ref}`)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        options.warn?.(`the merged branch ${pull.branch} of ${repo} was not deleted: ${reason}`)
      }
    },

    async close(token: string, repo: string, number: number): Promise<void> {
      await request(token, 'pr close', 'PATCH', `/repos/${repo}/pulls/${number}`, {
        state: 'closed',
      })
    },
  }
}

export type GithubClient = ReturnType<typeof createGithubClient>
