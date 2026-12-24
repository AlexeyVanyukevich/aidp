import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { NotFoundError, RateLimitedError } from '../../shared/errors.js'
import { createFailureLimiter } from '../../shared/rate-limit.js'
import { isHosted } from './access.js'
import { SESSION_DAYS } from './auth.service.js'
import { secureFlag, sessionCookie } from './auth.routes.js'
import { encodeLogin, loginCookie, readLogin, type ProviderName } from './providers.js'
import { StartBody } from './providers.schemas.js'
import { ProviderService } from './providers.service.js'

const ATTEMPTS = 10
const WINDOW_MS = 15 * 60_000

/** Registered after `registerAuth`, which supplies `app.auth` and lets these routes through. */
export function registerProviders(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const hosted = isHosted(app)
  const service = new ProviderService(app.db, app.clock, app.auth, app.config)
  // One count for both callbacks, by address: a failed redirect from either provider is one.
  const limiter = createFailureLimiter({ clock: app.clock, max: ATTEMPTS, windowMs: WINDOW_MS })
  const secure = secureFlag(app.config) !== ''

  const need = (provider?: ProviderName): void => {
    if (!hosted || (provider !== undefined && !service.has(provider))) {
      throw new NotFoundError('Route not found')
    }
  }

  app.get('/api/auth/providers', async () => {
    need()
    return service.available()
  })

  for (const provider of ['oidc', 'github'] as const) {
    app.post(
      `/api/auth/${provider}/start`,
      { schema: { body: StartBody } },
      async (request, reply) => {
        need(provider)
        const { url, login } = await service.start(provider, request.body.invitation)
        void reply.header('set-cookie', loginCookie(encodeLogin(login), secure))
        return { url }
      },
    )

    app.get(
      `/api/auth/${provider}/callback`,
      {
        onRequest: async (request) => {
          if (!hosted || !service.has(provider)) return
          const wait = limiter.retryAfter(request.ip)
          if (wait !== null) throw new RateLimitedError(wait)
        },
      },
      async (request, reply) => {
        need(provider)
        const query = new URL(request.url, 'http://board.invalid').searchParams
        const token = await service.finish(provider, query, readLogin(request.headers.cookie))
        void reply.status(302)
        if (token === null) {
          limiter.fail(request.ip)
          void reply.header('set-cookie', loginCookie(undefined, secure))
          return reply.header('location', '/?sign_in=failed').send()
        }
        void reply.header('set-cookie', [
          sessionCookie(app.config, token, SESSION_DAYS * 86_400),
          loginCookie(undefined, secure),
        ])
        return reply.header('location', '/?signed_in=1').send()
      },
    )
  }
}
