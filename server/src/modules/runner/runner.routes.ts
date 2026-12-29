import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { Type } from 'typebox'
import { NotFoundError, UnauthorizedError } from '../../shared/errors.js'
import { bearer, resolveRunToken, sameSecret } from '../../shared/tokens.js'
import { HelpService } from '../approvals/help.service.js'
import { IdeaLane } from '../ideas/idea.service.js'
import { MockupLane } from '../mockups/mockup.service.js'
import { isHosted } from '../auth/access.js'
import { decryptSecret } from '../github/secrets.js'
import { authenticateRunner, type RunnerIdentity } from '../runners/key-auth.js'
import { requireHeldHelp, requireHeldRun, requireReadableRun } from '../runners/eligibility.js'
import { isMemberOfKey, readBoardSettings } from '../settings/settings.repository.js'
import { recordSighting } from '../runners/sightings.js'
import { CONNECTED_MS, publishHolderSighted } from '../runners/waiting.js'
import { RunRepository } from '../runs/run.repository.js'
import { RunService } from '../runs/run.service.js'
import {
  ClaimBody,
  EventsBody,
  HeartbeatBody,
  HelpFailBody,
  HelpEndedBody,
  HelpHeartbeatBody,
  HelpReleaseBody,
  RunParams,
  SignInBody,
} from './runner.schemas.js'
import { RunnerService } from './runner.service.js'

/** The same query as `/api/runs/:id/events` takes. */
const EventsQuery = Type.Object(
  {
    after: Type.Optional(Type.String({ maxLength: 100 })),
    limit: Type.Optional(Type.String({ pattern: '^(?:[1-9][0-9]{0,2}|1000)$' })),
  },
  { additionalProperties: false },
)

declare module 'fastify' {
  interface FastifyRequest {
    /** The registered runner behind a hosted board's key route; null on a local board. */
    runner: RunnerIdentity | null
    runContext: {
      runId: string
      taskId: string | null
      projectId: string | null
      helpId: string | null
    } | null
  }
}

export function registerRunner(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new RunnerService(app.db, app.bus, app.clock, app.config.machineId)
  const helps = new HelpService(app.db, app.bus, app.clock, app.config.machineId)
  const ideas = new IdeaLane(app.db, app.bus, app.clock, app.config.machineId)
  const mockups = new MockupLane(app.db, app.bus, app.clock, app.config.machineId)
  app.decorateRequest('runContext', null)
  app.decorateRequest('runner', null)
  const hosted = isHosted(app)

  const runnerKey = async (request: FastifyRequest) => {
    if (hosted) {
      request.runner = await authenticateRunner(app.db, request.headers.authorization, app.clock())
      return
    }
    const token = bearer(request.headers.authorization)
    if (token === undefined || !sameSecret(token, app.config.runnerKey))
      throw new UnauthorizedError()
  }
  const runToken = async (request: FastifyRequest) => {
    request.runContext = await resolveRunToken(app.db, request.headers.authorization, app.clock())
  }
  /**
   * A local board has no registration to mark, so it records each claim and heartbeat by the name
   * sent, as the request arrives: a waiting claim is sighted before it waits.
   */
  const sighted = async (request: FastifyRequest) => {
    if (hosted) return
    const { runner_id: runnerId } = request.body as { runner_id: string }
    const now = app.clock()
    const previous = await recordSighting(app.db, runnerId, now)
    if (previous === null || now.getTime() - previous.getTime() > CONNECTED_MS)
      await publishHolderSighted(app.db, runnerId, now)
  }
  /** A hosted runner is who its key says, whatever the body names; a local one names itself. */
  const identity = (request: FastifyRequest, named: string) => request.runner?.id ?? named
  /** The registered runner its answers are limited to; a local board limits none. */
  const holder = (request: FastifyRequest) => request.runner?.id
  /** On a hosted board a runner acts only on what it claimed. */
  const holdsRun = async (request: FastifyRequest, runId: string) => {
    if (request.runner !== null) await requireHeldRun(app.db, runId, request.runner.id)
  }
  const holdsHelp = async (request: FastifyRequest, helpId: string) => {
    if (request.runner !== null) await requireHeldHelp(app.db, helpId, request.runner.id)
  }
  const runs = new RunService(new RunRepository(app.db))
  const readsRun = async (request: FastifyRequest, runId: string) => {
    if (request.runner !== null) await requireReadableRun(app.db, runId, request.runner)
  }
  /** A claim's answer: a hosted board's folders are not on the runner's machine. */
  const forRunner = <T>(work: T): T =>
    hosted
      ? (JSON.parse(
          JSON.stringify(work, (key, value: unknown) => (key === 'repo_path' ? null : value)),
        ) as T)
      : work
  const context = (request: FastifyRequest) => {
    if (request.runContext === null) throw new UnauthorizedError()
    return request.runContext
  }

  /**
   * The board-wide values a runner uses for a piece of work. On a hosted board the untested-Claude
   * switch is the calling runner's own, and the board's own project key is told only to a runner
   * whose owner belongs to that project.
   */
  app.get('/api/runner/settings', { preValidation: runnerKey }, async (request) => {
    const stored = await readBoardSettings(app.db)
    const runner = request.runner
    if (runner === null) {
      return {
        context_ceiling_tokens: stored.context_ceiling_tokens,
        board_project_key: stored.board_project_key,
        allow_untested: stored.claude_allow_untested,
        claude_accounts: true,
      }
    }
    const own = await app.db
      .selectFrom('runners')
      .select('allow_untested')
      .where('id', '=', runner.id)
      .executeTakeFirst()
    const key = stored.board_project_key
    const member = key !== null && (await isMemberOfKey(app.db, runner.ownerId, key))
    return {
      context_ceiling_tokens: stored.context_ceiling_tokens,
      board_project_key: member ? key : null,
      allow_untested: own?.allow_untested === true,
      claude_accounts: false,
    }
  })

  /**
   * How a project's Claude Code processes sign in. The one route that returns a token, so: a
   * local board only, the runner's key only, never cached, and the token is decrypted here and
   * nowhere else. The runner asks before each process and keeps nothing.
   */
  app.post(
    '/api/runner/claude-sign-in',
    {
      onRequest: async () => {
        if (hosted) throw new NotFoundError('Route not found')
      },
      preValidation: runnerKey,
      schema: { body: SignInBody },
    },
    async (request, reply) => {
      void reply.header('cache-control', 'no-store')
      const project = await app.db
        .selectFrom('projects')
        .leftJoin('claude_accounts', 'claude_accounts.id', 'projects.claude_account_id')
        .select([
          'projects.claude_signin',
          'claude_accounts.name as account_name',
          'claude_accounts.token_enc',
        ])
        .where('projects.key', '=', request.body.project)
        .executeTakeFirst()
      if (project === undefined) throw new NotFoundError(`No project ${request.body.project}`)
      if (project.claude_signin === 'machine') return { approach: 'machine' as const }
      if (project.claude_signin === null || project.account_name === null) {
        return { approach: 'unset' as const }
      }
      const key = app.config.secretsKey
      if (key === undefined || project.token_enc === null) {
        return {
          approach: 'unavailable' as const,
          account: project.account_name,
          reason: 'no_secrets_key' as const,
        }
      }
      try {
        return {
          approach: 'account' as const,
          account: project.account_name,
          token: decryptSecret(project.token_enc, key),
        }
      } catch {
        return {
          approach: 'unavailable' as const,
          account: project.account_name,
          reason: 'undecryptable' as const,
        }
      }
    },
  )

  app.post(
    '/api/runner/claim',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: ClaimBody } },
    async (request) => ({
      work: forRunner(
        await service.claim(
          identity(request, request.body.runner_id),
          request.body.wait_ms ?? app.config.claimWaitMs,
          request.body.kinds,
          hosted,
        ),
      ),
    }),
  )

  app.post(
    '/api/runner/heartbeat',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: HeartbeatBody } },
    async (request) =>
      service.heartbeat(identity(request, request.body.runner_id), request.body.run_ids),
  )

  app.post(
    '/api/runner/helps/claim',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: ClaimBody } },
    async (request) => ({
      help: forRunner(
        await helps.claim(
          identity(request, request.body.runner_id),
          request.body.wait_ms ?? app.config.claimWaitMs,
          hosted,
        ),
      ),
    }),
  )

  app.post(
    '/api/runner/helps/ended',
    { preValidation: runnerKey, schema: { body: HelpEndedBody } },
    async (request) => ({
      ended: await helps.ended(request.body.run_ids, holder(request)),
    }),
  )

  app.post(
    '/api/runner/helps/heartbeat',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: HelpHeartbeatBody } },
    async (request) =>
      helps.heartbeat(identity(request, request.body.runner_id), request.body.help_ids),
  )

  app.post(
    '/api/runner/helps/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => {
      await holdsHelp(request, request.params.id)
      return helps.issueToken(request.params.id)
    },
  )

  app.post(
    '/api/runner/helps/:id/fail',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpFailBody } },
    async (request, reply) => {
      await holdsHelp(request, request.params.id)
      await helps.fail(request.params.id, request.body.reason)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/helps/:id/release',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpReleaseBody } },
    async (request, reply) => {
      await holdsHelp(request, request.params.id)
      await helps.release(request.params.id, identity(request, request.body.runner_id))
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/ideas/claim',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: ClaimBody } },
    async (request) => ({
      ideas: forRunner(
        await ideas.claim(
          identity(request, request.body.runner_id),
          request.body.wait_ms ?? app.config.claimWaitMs,
          hosted,
        ),
      ),
    }),
  )

  app.post(
    '/api/runner/ideas/ended',
    { preValidation: runnerKey, schema: { body: HelpEndedBody } },
    async (request) => ({
      ended: await ideas.ended(request.body.run_ids, holder(request)),
    }),
  )

  app.post(
    '/api/runner/ideas/heartbeat',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: HeartbeatBody } },
    async (request) =>
      ideas.heartbeat(identity(request, request.body.runner_id), request.body.run_ids),
  )

  app.post(
    '/api/runner/ideas/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => {
      await holdsRun(request, request.params.id)
      return ideas.issueToken(request.params.id)
    },
  )

  app.post(
    '/api/runner/ideas/:id/fail',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpFailBody } },
    async (request, reply) => {
      await holdsRun(request, request.params.id)
      await ideas.fail(request.params.id, request.body.reason)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/ideas/:id/release',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpReleaseBody } },
    async (request, reply) => {
      await holdsRun(request, request.params.id)
      await ideas.release(request.params.id, identity(request, request.body.runner_id))
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/mockups/claim',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: ClaimBody } },
    async (request) => ({
      mockup: forRunner(
        await mockups.claim(
          identity(request, request.body.runner_id),
          request.body.wait_ms ?? app.config.claimWaitMs,
          hosted,
        ),
      ),
    }),
  )

  app.post(
    '/api/runner/mockups/ended',
    { preValidation: runnerKey, schema: { body: HelpEndedBody } },
    async (request) => ({
      ended: await mockups.ended(request.body.run_ids, holder(request)),
    }),
  )

  app.post(
    '/api/runner/mockups/heartbeat',
    { preValidation: runnerKey, preHandler: sighted, schema: { body: HeartbeatBody } },
    async (request) =>
      mockups.heartbeat(identity(request, request.body.runner_id), request.body.run_ids),
  )

  app.post(
    '/api/runner/mockups/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => {
      await holdsRun(request, request.params.id)
      return mockups.issueToken(request.params.id)
    },
  )

  app.post(
    '/api/runner/mockups/:id/fail',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpFailBody } },
    async (request, reply) => {
      await holdsRun(request, request.params.id)
      await mockups.fail(request.params.id, request.body.reason)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/mockups/:id/release',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpReleaseBody } },
    async (request, reply) => {
      await holdsRun(request, request.params.id)
      await mockups.release(request.params.id, identity(request, request.body.runner_id))
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/runs/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => {
      await holdsRun(request, request.params.id)
      return service.issueToken(request.params.id)
    },
  )

  app.get(
    '/api/runner/runs/:id',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => {
      await readsRun(request, request.params.id)
      return runs.get(request.params.id)
    },
  )

  app.get(
    '/api/runner/runs/:id/events',
    { preValidation: runnerKey, schema: { params: RunParams, querystring: EventsQuery } },
    async (request) => {
      await readsRun(request, request.params.id)
      const { after, limit } = request.query
      return runs.events(request.params.id, after, Number(limit ?? 500))
    },
  )

  app.post(
    '/api/runner/events',
    { preValidation: runToken, schema: { body: EventsBody } },
    async (request) => service.ingest(context(request), request.body.events),
  )

  app.post('/api/runner/tokens/retire', { preValidation: runToken }, async (request, reply) => {
    await service.retire(bearer(request.headers.authorization) ?? '')
    reply.status(204)
  })
}
