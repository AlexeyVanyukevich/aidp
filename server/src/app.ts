import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Config } from './config.js'
import type { Database } from './db/schema.js'
import { registerAuth } from './modules/auth/auth.routes.js'
import { registerProviders } from './modules/auth/providers.routes.js'
import { registerInvitations } from './modules/auth/invitations.routes.js'
import { registerMembershipHook } from './modules/auth/access.js'
import { registerApprovals } from './modules/approvals/approval.routes.js'
import { registerCosts } from './modules/costs/cost.routes.js'
import { createLookup, type Lookup } from './modules/lookup/lookup.js'
import { registerIdeas } from './modules/ideas/idea.routes.js'
import { registerMockups } from './modules/mockups/mockup.routes.js'
import { registerProposals } from './modules/proposals/proposal.routes.js'
import { registerMcp } from './modules/mcp/mcp.routes.js'
import { registerClaudeAccounts } from './modules/claude-accounts/claude-account.routes.js'
import { registerProjects } from './modules/projects/project.routes.js'
import { createRepoInspector, type RepoInspector } from './modules/projects/repo-inspector.js'
import { createRepoKeeper, type RepoKeeper } from './modules/projects/repo-keeper.js'
import { createStartReads, type StartReads } from './modules/projects/start-git.js'
import { realPathRules, type PathRules } from './modules/projects/repo-path.js'
import { registerRunner } from './modules/runner/runner.routes.js'
import { registerRunnerRegistration } from './modules/runners/registration.routes.js'
import { registerSettings } from './modules/settings/settings.routes.js'
import { registerPrFiles } from './modules/runs/pr-files.js'
import { resolveGhBin } from './modules/runs/gh-bin.js'
import { createGithubClient, type GithubClientOptions } from './modules/github/client.js'
import { gitCredentialLookup, type CredentialLookup } from './modules/github/credential.js'
import { createGithub, type Github } from './modules/github/resolver.js'
import { makeGh, type Gh } from './modules/runs/pr-poller.js'
import { PullResults } from './modules/reports/pull-results.js'
import { registerReports } from './modules/reports/report.routes.js'
import { registerRuns } from './modules/runs/run.routes.js'
import { registerSpecs } from './modules/specs/spec.routes.js'
import { registerStream } from './modules/stream/stream.routes.js'
import { registerTasks } from './modules/tasks/task.routes.js'
import { Bus } from './shared/bus.js'
import { ForbiddenOriginError, ValidationError, registerErrorHandler } from './shared/errors.js'
import { isAllowedHost, isSameOrigin } from './shared/hosts.js'

export interface AppDeps {
  config: Config
  db: Kysely<Database>
  /** Injected so sweepers and expiries are testable without waiting. */
  clock?: () => Date
  repoInspector?: RepoInspector
  /** The board's own clones and the checks made in them: real git unless a test injects one. */
  repoKeeper?: RepoKeeper
  /** The git reads behind Start the project: real git unless a test injects them. */
  startReads?: StartReads
  /** The registry and release lookups: the real hosts unless a test injects a fetch. */
  lookup?: Lookup
  /** How a repository path is judged: the machine's own rules unless a test injects others. */
  paths?: PathRules
  /** The Node platform of the board's machine: `process.platform` unless a test injects one. */
  platform?: NodeJS.Platform
  bus?: Bus
  /** The `gh` fallback: `GH_BIN` resolved unless a test injects one, or null for none. */
  gh?: Gh | null
  /** git's credential for github.com: real git unless a test injects a lookup. */
  credential?: CredentialLookup
  /** How GitHub's REST API is reached: `fetch` unless a test injects one. */
  githubFetch?: GithubClientOptions['fetch']
}

declare module 'fastify' {
  interface FastifyInstance {
    db: Kysely<Database>
    config: Config
    clock: () => Date
    repoInspector: RepoInspector
    repoKeeper: RepoKeeper
    startReads: StartReads
    lookup: Lookup
    paths: PathRules
    platform: NodeJS.Platform
    bus: Bus
    github: Github
    pullResults: PullResults
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: deps.config.logLevel,
      redact: ['req.headers.authorization'],
    },
    // No coercion: in a `string | null` field it turns a null into "", and in a number one into
    // 0, so the runner's nulls would arrive as values. Query strings parse their own numbers.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    bodyLimit: 5 * 1024 * 1024,
    // `close()` ends open connections too, so an `/api/stream` reader cannot hold a shutdown.
    forceCloseConnections: true,
    // One proxy hop: `request.ip` is the rightmost X-Forwarded-For entry, never one the client wrote.
    ...(deps.config.trustProxy === true
      ? { trustProxy: (_address: string, hop: number) => hop < 1 }
      : {}),
  }).withTypeProvider<TypeBoxTypeProvider>()

  app.decorate('db', deps.db)
  app.decorate('config', deps.config)
  app.decorate('clock', deps.clock ?? (() => new Date()))
  const bus =
    deps.bus ??
    new Bus(deps.config.databaseUrl, {
      log: (message, error) => app.log.warn({ err: error }, message),
    })
  app.decorate('bus', bus)
  app.addHook('onReady', async () => {
    if (deps.bus === undefined) await bus.start()
  })
  app.addHook('onClose', async () => {
    if (deps.bus === undefined) await bus.stop()
  })
  registerErrorHandler(app)
  app.decorate('repoInspector', deps.repoInspector ?? createRepoInspector())
  app.decorate(
    'repoKeeper',
    deps.repoKeeper ??
      createRepoKeeper({ home: deps.config.home, cloneBase: deps.config.cloneBase }),
  )
  app.decorate('startReads', deps.startReads ?? createStartReads())
  app.decorate('lookup', deps.lookup ?? createLookup())
  app.decorate('paths', deps.paths ?? realPathRules)
  app.decorate('platform', deps.platform ?? process.platform)
  // One way to GitHub for every call: the poller, Files changed, a merge or close pressed.
  app.decorate(
    'github',
    createGithub({
      db: deps.db,
      authMode: deps.config.authMode,
      secretsKey: deps.config.secretsKey,
      client: createGithubClient({
        ...(deps.config.githubApiUrl === undefined ? {} : { baseUrl: deps.config.githubApiUrl }),
        ...(deps.githubFetch === undefined ? {} : { fetch: deps.githubFetch }),
        warn: (line) => app.log.warn(line),
      }),
      credential: deps.credential ?? gitCredentialLookup(),
      gh: deps.gh === undefined ? ghFallback(deps.config.ghBin, app) : deps.gh,
      log: app.log,
    }),
  )
  // What the background reading of pull requests learned, shared with the report.
  app.decorate('pullResults', new PullResults(deps.db, app.github, app.log))

  // In `local` mode no sign-in is not no protection: any page open in the owner's browser can reach 127.0.0.1.
  app.addHook('onRequest', async (request) => {
    if (!isAllowedHost(request.headers.host, deps.config.allowedHosts)) {
      throw new ForbiddenOriginError('This host is not one the board answers to')
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (!isSameOrigin(request.headers.origin, request.headers.host)) {
        throw new ForbiddenOriginError('This request did not come from the board')
      }
    }
  })

  if (deps.config.publicUrl?.startsWith('https:') === true) {
    app.addHook('onRequest', async (_request, reply) => {
      void reply
        .header('strict-transport-security', 'max-age=31536000; includeSubDomains')
        .header('x-content-type-options', 'nosniff')
        .header('x-frame-options', 'DENY')
    })
  }

  if (deps.config.authMode === 'hosted') {
    // A hosted board makes a project from its GitHub repository only, never from a folder on
    // the server's machine. Refused before any path is read.
    app.addHook('preValidation', async (request) => {
      const route = `${request.method} ${request.routeOptions.url ?? ''}`
      if (route !== 'POST /api/projects' && route !== 'PATCH /api/projects/:key') return
      const body = request.body as
        | { repo_path?: unknown; claude_signin?: unknown; claude_account_id?: unknown }
        | null
        | undefined
      // A hosted board neither stores nor sends a Claude credential.
      for (const field of ['claude_signin', 'claude_account_id'] as const) {
        if (body?.[field] !== undefined) {
          throw new ValidationError(`A hosted board takes no ${field}`, {
            field,
            reason: 'not_allowed_hosted',
          })
        }
      }
      if (typeof body?.repo_path === 'string') {
        throw new ValidationError('A hosted board takes no repo_path', {
          field: 'repo_path',
          reason: 'not_allowed_hosted',
        })
      }
    })
  }

  registerAuth(app)
  registerInvitations(app)
  registerProviders(app)
  registerMembershipHook(app)

  app.get('/api/health', async () => ({ status: 'ok' }))
  registerProjects(app)
  registerClaudeAccounts(app)
  registerTasks(app)
  registerSpecs(app)
  registerRunner(app)
  registerRunnerRegistration(app)
  registerSettings(app)
  registerMcp(app)
  registerRuns(app)
  registerPrFiles(app)
  registerCosts(app)
  registerReports(app)
  registerApprovals(app)
  registerProposals(app)
  registerIdeas(app)
  registerMockups(app)
  registerStream(app)

  await registerSpa(app)
  return app
}

function ghFallback(ghBin: string, app: { log: { warn(line: string): void } }): Gh | null {
  const { bin, found } = resolveGhBin(ghBin, {
    platform: process.platform,
    env: process.env,
    warn: (line) => app.log.warn(line),
  })
  return found ? makeGh(bin) : null
}

/**
 * The single-page app is served from the same origin as the API. Unknown non-API paths fall
 * through to index.html so a client-side route survives a reload.
 */
async function registerSpa(app: FastifyInstance): Promise<void> {
  const root = [
    resolve(import.meta.dirname, '../public'),
    resolve(import.meta.dirname, '../../public'),
  ].find((candidate) => existsSync(join(candidate, 'index.html')))

  if (root !== undefined) {
    await app.register(fastifyStatic, { root, index: ['index.html'] })
  } else {
    app.log.warn('no web build to serve; run npm run --workspace web build')
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/') || request.url.startsWith('/mcp') || root === undefined) {
      return reply.status(404).send({ error: 'not_found', message: 'Route not found' })
    }
    return reply.sendFile('index.html')
  })
}
