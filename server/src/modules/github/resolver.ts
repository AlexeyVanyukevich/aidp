import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { AppError, NotFoundError } from '../../shared/errors.js'
import type { Gh } from '../runs/pr-poller.js'
import {
  GithubError,
  pullResultOf,
  type GithubClient,
  type PullRequest,
  type PullRequestFile,
  type PullRequestState,
  type PullResult,
} from './client.js'
import type { CredentialLookup } from './credential.js'
import { decryptSecret } from './secrets.js'

/** GitHub (or `gh`) refused or did not answer: its reason travels in `details`. */
export class GhFailedError extends AppError {
  readonly statusCode = 502
  readonly code = 'gh_failed'
}

/** A hosted board never uses its machine's own credential or `gh`, so it does not suggest them. */
const NO_TOKEN = {
  local:
    'the project has no GitHub token: save one in its settings, or give this machine a github.com git credential or gh',
  hosted: 'the project has no GitHub token: its owner can save one in its settings',
}

/** The pull-request operations of one project's repository. Each failure is `gh_failed`. */
export interface PullRequests {
  state(number: number): Promise<PullRequestState>
  files(number: number): Promise<PullRequestFile[]>
  /** The state with GitHub's time; a missing pull request or a missing time fails. */
  result(number: number): Promise<PullResult>
  /** Undefined when there is no such pull request. */
  read(number: number): Promise<PullRequest | undefined>
  /** The open pull request of this repository's own branch. */
  findOpen(branch: string): Promise<{ number: number; url: string } | undefined>
  merge(number: number, sha: string): Promise<void>
  close(number: number): Promise<void>
}

export interface ProjectRepo {
  github_repo: string
  github_token_enc: string | null
}

export interface Github {
  forRepository(project: ProjectRepo): PullRequests
  forProject(projectId: string): Promise<PullRequests>
  /** Reads the repository with a token nothing has saved yet; throws `GithubError`. */
  checkToken(repo: string, token: string): Promise<void>
}

export interface GithubDeps {
  db?: Kysely<Database>
  authMode: 'local' | 'hosted'
  secretsKey?: Buffer | undefined
  client: GithubClient
  credential: CredentialLookup
  /** Null when no `gh` resolved. */
  gh: Gh | null
  log: { warn(obj: object, msg: string): void }
}

type Source = { token: string } | { gh: Gh }

export function createGithub(deps: GithubDeps): Github {
  const failed = (command: string, stderr: string): GhFailedError => {
    // A read is warned of where it is made; a merge or a close has nowhere else to say it.
    if (command === 'pr merge' || command === 'pr close')
      deps.log.warn({ command, stderr }, 'a GitHub call failed')
    return new GhFailedError('gh failed', { stderr, command })
  }

  /** The saved token, else (only for the owner's own board) git's credential, else `gh`. */
  async function source(project: ProjectRepo, command: string): Promise<Source> {
    if (project.github_token_enc !== null) {
      if (deps.secretsKey !== undefined) {
        try {
          return { token: decryptSecret(project.github_token_enc, deps.secretsKey) }
        } catch {
          // Said below: the error of a failed decryption names nothing useful.
        }
      }
      throw failed(command, 'the saved token cannot be read: SECRETS_KEY is missing or changed')
    }
    // A hosted board never uses the server machine's own credential or gh login.
    if (deps.authMode === 'local') {
      const held = await deps.credential(project.github_repo.split('/')[0] ?? '')
      if (held !== null) return { token: held }
      if (deps.gh !== null) return { gh: deps.gh }
    }
    throw failed(command, NO_TOKEN[deps.authMode])
  }

  function forRepository(project: ProjectRepo): PullRequests {
    const repo = project.github_repo

    async function through<T>(
      command: string,
      api: (token: string) => Promise<T>,
      cli: (gh: Gh) => Promise<T>,
    ): Promise<T> {
      const from = await source(project, command)
      if ('gh' in from) return cli(from.gh)
      try {
        return await api(from.token)
      } catch (error) {
        // Named by the operation asked for: a merge that fails on its first read is a failed merge.
        if (error instanceof GithubError) throw failed(command, error.message)
        throw error
      }
    }

    const run = async (gh: Gh, args: string[]): Promise<string> => {
      const out = await gh(args)
      if (out.code !== 0) throw failed(args.slice(0, 2).join(' '), out.stderr.trim())
      return out.stdout
    }
    const view = (number: number, fields: string) => [
      'pr',
      'view',
      String(number),
      '--repo',
      repo,
      '--json',
      fields,
    ]

    return {
      state: (number) =>
        through(
          'pr view',
          async (token) => {
            const pull = await deps.client.readPullRequest(token, repo, number)
            if (pull === undefined) throw new GithubError('Not Found', 'pr view', 404)
            return pull.state
          },
          async (gh) =>
            (JSON.parse(await run(gh, view(number, 'state'))) as { state: PullRequestState }).state,
        ),
      result: (number) =>
        through(
          'pr view',
          (token) => deps.client.readResult(token, repo, number),
          async (gh) => {
            const stdout = await run(gh, view(number, 'state,mergedAt,closedAt'))
            const pull = JSON.parse(stdout) as {
              state: PullRequestState
              mergedAt?: string | null
              closedAt?: string | null
            }
            try {
              return pullResultOf(pull.state, pull.mergedAt, pull.closedAt)
            } catch (error) {
              if (error instanceof GithubError) throw failed('pr view', error.message)
              throw error
            }
          },
        ),
      files: (number) =>
        through(
          'pr view',
          (token) => deps.client.listFiles(token, repo, number),
          async (gh) =>
            (JSON.parse(await run(gh, view(number, 'files'))) as { files: PullRequestFile[] })
              .files,
        ),
      read: (number) =>
        through(
          'pr view',
          (token) => deps.client.readPullRequest(token, repo, number),
          async (gh) => {
            const args = view(number, 'number,url,state,headRefName,isCrossRepository')
            const out = await gh(args)
            if (out.code !== 0) {
              if (out.stderr.includes('Could not resolve to a PullRequest')) return undefined
              throw failed('pr view', out.stderr.trim())
            }
            const pull = JSON.parse(out.stdout) as {
              number: number
              url: string
              state: PullRequestState
              headRefName: string
              isCrossRepository: boolean
            }
            return {
              number: pull.number,
              url: pull.url,
              state: pull.state,
              branch: pull.headRefName,
              sameRepository: !pull.isCrossRepository,
            }
          },
        ),
      findOpen: (branch) =>
        through(
          'pr list',
          async (token) => {
            const [pull] = await deps.client.listOpen(token, repo, branch)
            return pull === undefined ? undefined : { number: pull.number, url: pull.url }
          },
          async (gh) => {
            const stdout = await run(gh, [
              'pr',
              'list',
              '--repo',
              repo,
              '--head',
              branch,
              '--state',
              'open',
              '--json',
              'number,url,isCrossRepository',
            ])
            const pull = (
              JSON.parse(stdout) as { number: number; url: string; isCrossRepository?: boolean }[]
            ).find((found) => found.isCrossRepository !== true)
            return pull === undefined ? undefined : { number: pull.number, url: pull.url }
          },
        ),
      merge: (number, sha) =>
        through(
          'pr merge',
          (token) => deps.client.merge(token, repo, number, sha),
          async (gh) => {
            await run(gh, [
              'pr',
              'merge',
              String(number),
              '--repo',
              repo,
              '--rebase',
              '--delete-branch',
              '--match-head-commit',
              sha,
            ])
          },
        ),
      close: (number) =>
        through(
          'pr close',
          (token) => deps.client.close(token, repo, number),
          async (gh) => {
            await run(gh, ['pr', 'close', String(number), '--repo', repo])
          },
        ),
    }
  }

  return {
    forRepository,
    async forProject(projectId) {
      const project = await deps.db
        ?.selectFrom('projects')
        .select(['github_repo', 'github_token_enc'])
        .where('id', '=', projectId)
        .executeTakeFirst()
      if (project === undefined) throw new NotFoundError('No such project')
      return forRepository(project)
    },
    checkToken: (repo, token) => deps.client.readRepository(token, repo),
  }
}
