import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { NotFoundError, RateLimitedError, UnauthorizedError } from '../../shared/errors.js'
import { createFailureLimiter } from '../../shared/rate-limit.js'
import { ProjectKeyParams } from '../projects/project.schemas.js'
import { isHosted } from './access.js'
import { AcceptInvitationBody, InvitationBody, InvitationParams } from './invitations.schemas.js'
import { SESSION_DAYS } from './auth.service.js'
import { setCookie } from './auth.routes.js'
import { InvitationService } from './invitations.service.js'

const ATTEMPTS = 10
const WINDOW_MS = 15 * 60_000

/** Registered after `registerAuth`, which supplies `app.auth` and lets the accept route through. */
export function registerInvitations(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const hosted = isHosted(app)
  const service = new InvitationService(app.db, app.clock, app.auth)
  const limiter = createFailureLimiter({ clock: app.clock, max: ATTEMPTS, windowMs: WINDOW_MS })

  const needHosted = (): void => {
    if (!hosted) throw new NotFoundError('Route not found')
  }
  const actorOf = (request: FastifyRequest) => {
    if (request.actor === null) throw new UnauthorizedError()
    return request.actor
  }

  app.post(
    '/api/projects/:key/invitations',
    { schema: { params: ProjectKeyParams, body: InvitationBody } },
    async (request, reply) => {
      needHosted()
      const created = await service.create(
        request.params.key,
        actorOf(request).id,
        request.body.email,
      )
      reply.status(201)
      return created
    },
  )

  app.get(
    '/api/projects/:key/invitations',
    { schema: { params: ProjectKeyParams } },
    async (request) => {
      needHosted()
      return service.list(request.params.key, actorOf(request).id)
    },
  )

  app.delete(
    '/api/projects/:key/invitations/:id',
    { schema: { params: InvitationParams } },
    async (request, reply) => {
      needHosted()
      await service.revoke(request.params.key, actorOf(request).id, request.params.id)
      reply.status(204)
    },
  )

  // The limit is checked before the body is validated and counted from the answer, so a body
  // the schema refuses counts like any other failure.
  app.post(
    '/api/auth/invitation/accept',
    {
      schema: { body: AcceptInvitationBody },
      onRequest: async (request) => {
        if (!hosted) return
        if (app.config.oidc !== undefined || app.config.github !== undefined) {
          throw new NotFoundError('Route not found')
        }
        const wait = limiter.retryAfter(request.ip)
        if (wait !== null) throw new RateLimitedError(wait)
      },
      onResponse: async (request, reply) => {
        if (reply.statusCode === 400 || reply.statusCode === 401) limiter.fail(request.ip)
      },
    },
    async (request, reply) => {
      needHosted()
      // With a provider configured a person joins through the provider, never with a password.
      if (app.config.oidc !== undefined || app.config.github !== undefined) {
        throw new NotFoundError('Route not found')
      }
      const { actor, token, expires } = await service.accept(
        request.body.token,
        request.body.password,
      )
      void expires
      setCookie(reply, token, SESSION_DAYS * 86_400)
      return { user: actor, mode: 'hosted' as const }
    },
  )
}
