import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { requesterOf } from '../auth/requester.js'
import {
  IdeaHelpBody,
  IdeaParams,
  IdeaProjectParams,
  RequestIdeasBody,
  SettleIdeaBody,
} from './idea.schemas.js'
import { IdeaService } from './idea.service.js'

export function registerIdeas(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new IdeaService(app.db, app.bus, app.clock)

  app.post(
    '/api/projects/:key/ideas',
    { schema: { params: IdeaProjectParams, body: RequestIdeasBody } },
    async (request, reply) => {
      const run = await service.request(
        request.params.key,
        request.body.note,
        requesterOf(app, request),
      )
      reply.status(201)
      return run
    },
  )

  app.get('/api/projects/:key/ideas', { schema: { params: IdeaProjectParams } }, async (request) =>
    service.view(request.params.key),
  )

  app.post(
    '/api/projects/:key/ideas/:proposalId/settle',
    { schema: { params: IdeaParams, body: SettleIdeaBody } },
    async (request) =>
      service.settle(
        request.params.key,
        request.params.proposalId,
        request.body.variant,
        requesterOf(app, request),
      ),
  )

  app.post(
    '/api/projects/:key/ideas/:proposalId/helps',
    { schema: { params: IdeaParams, body: IdeaHelpBody } },
    async (request, reply) => {
      reply.status(201)
      return service.askHelp(
        request.params.key,
        request.params.proposalId,
        request.body.mode,
        requesterOf(app, request),
      )
    },
  )
}
