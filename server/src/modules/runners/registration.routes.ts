import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { NotFoundError, UnauthorizedError } from '../../shared/errors.js'
import { isHosted } from '../auth/access.js'
import { CreateRunnerBody, RunnerIdParams, UpdateRunnerBody } from './registration.schemas.js'
import { RegistrationService } from './registration.service.js'

/** A signed-in user's own runners, on a hosted board only. */
export function registerRunnerRegistration(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new RegistrationService(app.db, app.clock)

  // Refused before the body is read: a local board has no such route.
  const onRequest = async () => {
    if (!isHosted(app)) throw new NotFoundError('Route not found')
  }
  const ownerOf = (request: FastifyRequest) => {
    if (request.actor === null) throw new UnauthorizedError()
    return request.actor.id
  }

  app.get('/api/runners', { onRequest }, async (request) => service.list(ownerOf(request)))

  app.post(
    '/api/runners',
    { onRequest, schema: { body: CreateRunnerBody } },
    async (request, reply) => {
      const added = await service.create(ownerOf(request), request.body)
      reply.status(201)
      return added
    },
  )

  app.patch(
    '/api/runners/:id',
    { onRequest, schema: { params: RunnerIdParams, body: UpdateRunnerBody } },
    async (request) => service.update(ownerOf(request), request.params.id, request.body),
  )

  app.delete(
    '/api/runners/:id',
    { onRequest, schema: { params: RunnerIdParams } },
    async (request, reply) => {
      await service.remove(ownerOf(request), request.params.id)
      reply.status(204)
    },
  )
}
