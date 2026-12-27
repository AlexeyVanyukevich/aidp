import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { UnauthorizedError } from '../../shared/errors.js'
import { bearer, resolveRunToken, sameSecret } from '../../shared/tokens.js'
import { HelpService } from '../approvals/help.service.js'
import { IdeaLane } from '../ideas/idea.service.js'
import { MockupLane } from '../mockups/mockup.service.js'
import {
  ClaimBody,
  EventsBody,
  HeartbeatBody,
  HelpFailBody,
  HelpEndedBody,
  HelpHeartbeatBody,
  HelpReleaseBody,
  RunParams,
} from './runner.schemas.js'
import { RunnerService } from './runner.service.js'

declare module 'fastify' {
  interface FastifyRequest {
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
  const service = new RunnerService(app.db, app.bus, app.clock, app.config.resumeAtReset === true)
  const helps = new HelpService(app.db, app.bus, app.clock)
  const ideas = new IdeaLane(app.db, app.bus, app.clock)
  const mockups = new MockupLane(app.db, app.bus, app.clock)
  app.decorateRequest('runContext', null)

  const runnerKey = async (request: FastifyRequest) => {
    const token = bearer(request.headers.authorization)
    if (token === undefined || !sameSecret(token, app.config.runnerKey))
      throw new UnauthorizedError()
  }
  const runToken = async (request: FastifyRequest) => {
    request.runContext = await resolveRunToken(app.db, request.headers.authorization, app.clock())
  }
  const context = (request: FastifyRequest) => {
    if (request.runContext === null) throw new UnauthorizedError()
    return request.runContext
  }

  app.post(
    '/api/runner/claim',
    { preValidation: runnerKey, schema: { body: ClaimBody } },
    async (request) => ({
      work: await service.claim(
        request.body.runner_id,
        request.body.wait_ms ?? app.config.claimWaitMs,
        request.body.kinds,
      ),
    }),
  )

  app.post(
    '/api/runner/heartbeat',
    { preValidation: runnerKey, schema: { body: HeartbeatBody } },
    async (request) => service.heartbeat(request.body.runner_id, request.body.run_ids),
  )

  app.post(
    '/api/runner/helps/claim',
    { preValidation: runnerKey, schema: { body: ClaimBody } },
    async (request) => ({
      help: await helps.claim(
        request.body.runner_id,
        request.body.wait_ms ?? app.config.claimWaitMs,
      ),
    }),
  )

  app.post(
    '/api/runner/helps/ended',
    { preValidation: runnerKey, schema: { body: HelpEndedBody } },
    async (request) => ({ ended: await helps.ended(request.body.run_ids) }),
  )

  app.post(
    '/api/runner/helps/heartbeat',
    { preValidation: runnerKey, schema: { body: HelpHeartbeatBody } },
    async (request) => helps.heartbeat(request.body.runner_id, request.body.help_ids),
  )

  app.post(
    '/api/runner/helps/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => helps.issueToken(request.params.id),
  )

  app.post(
    '/api/runner/helps/:id/fail',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpFailBody } },
    async (request, reply) => {
      await helps.fail(request.params.id, request.body.reason)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/helps/:id/release',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpReleaseBody } },
    async (request, reply) => {
      await helps.release(request.params.id, request.body.runner_id)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/ideas/claim',
    { preValidation: runnerKey, schema: { body: ClaimBody } },
    async (request) => ({
      ideas: await ideas.claim(
        request.body.runner_id,
        request.body.wait_ms ?? app.config.claimWaitMs,
      ),
    }),
  )

  app.post(
    '/api/runner/ideas/ended',
    { preValidation: runnerKey, schema: { body: HelpEndedBody } },
    async (request) => ({ ended: await ideas.ended(request.body.run_ids) }),
  )

  app.post(
    '/api/runner/ideas/heartbeat',
    { preValidation: runnerKey, schema: { body: HeartbeatBody } },
    async (request) => ideas.heartbeat(request.body.runner_id, request.body.run_ids),
  )

  app.post(
    '/api/runner/ideas/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => ideas.issueToken(request.params.id),
  )

  app.post(
    '/api/runner/ideas/:id/fail',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpFailBody } },
    async (request, reply) => {
      await ideas.fail(request.params.id, request.body.reason)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/ideas/:id/release',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpReleaseBody } },
    async (request, reply) => {
      await ideas.release(request.params.id, request.body.runner_id)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/mockups/claim',
    { preValidation: runnerKey, schema: { body: ClaimBody } },
    async (request) => ({
      mockup: await mockups.claim(
        request.body.runner_id,
        request.body.wait_ms ?? app.config.claimWaitMs,
      ),
    }),
  )

  app.post(
    '/api/runner/mockups/ended',
    { preValidation: runnerKey, schema: { body: HelpEndedBody } },
    async (request) => ({ ended: await mockups.ended(request.body.run_ids) }),
  )

  app.post(
    '/api/runner/mockups/heartbeat',
    { preValidation: runnerKey, schema: { body: HeartbeatBody } },
    async (request) => mockups.heartbeat(request.body.runner_id, request.body.run_ids),
  )

  app.post(
    '/api/runner/mockups/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => mockups.issueToken(request.params.id),
  )

  app.post(
    '/api/runner/mockups/:id/fail',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpFailBody } },
    async (request, reply) => {
      await mockups.fail(request.params.id, request.body.reason)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/mockups/:id/release',
    { preValidation: runnerKey, schema: { params: RunParams, body: HelpReleaseBody } },
    async (request, reply) => {
      await mockups.release(request.params.id, request.body.runner_id)
      reply.status(204)
    },
  )

  app.post(
    '/api/runner/runs/:id/tokens',
    { preValidation: runnerKey, schema: { params: RunParams } },
    async (request) => service.issueToken(request.params.id),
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
