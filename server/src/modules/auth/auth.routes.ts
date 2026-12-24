import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { NotFoundError, UnauthorizedError } from '../../shared/errors.js'
import { AuthService, SESSION_DAYS, type Actor } from './auth.service.js'
import { isHosted } from './access.js'
import { PasswordBody, SignInBody } from './auth.schemas.js'

export const COOKIE = 'board_session'

declare module 'fastify' {
  interface FastifyRequest {
    /** The user the request acts as; null on a route outside `/api/`. */
    actor: Actor | null
    sessionId: string | null
  }
  interface FastifyInstance {
    auth: AuthService
  }
}

function cookieToken(request: FastifyRequest): string | undefined {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name === COOKIE && value.length > 0) return value.join('=')
  }
  return undefined
}

/** `; Secure` when the board's public address is https, else nothing. */
export function secureFlag(config: { publicUrl?: string | undefined }): string {
  return config.publicUrl?.startsWith('https:') === true ? '; Secure' : ''
}

export function setCookie(reply: FastifyReply, token: string, maxAgeSeconds: number): void {
  void reply.header(
    'set-cookie',
    `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secureFlag(reply.server.config)}`,
  )
}

/** Routes a restricted session (a one-time password not yet changed) may still use. */
const RESTRICTED_OK = new Set([
  'GET /api/auth/me',
  'POST /api/auth/password',
  'POST /api/auth/sign-out',
])

function isPublic(method: string, path: string): boolean {
  return (
    (method === 'GET' && path === '/api/health') ||
    (method === 'POST' && path === '/api/auth/sign-in') ||
    (method === 'POST' && path === '/api/auth/invitation/accept') ||
    path.startsWith('/api/runner/')
  )
}

/** Registered after the Host and Origin hook, so that one still runs first. */
export function registerAuth(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const auth = new AuthService(app.db, app.clock)
  app.decorate('auth', auth)
  app.decorateRequest('actor', null)
  app.decorateRequest('sessionId', null)
  const hosted = isHosted(app)

  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?')[0] ?? ''
    if (!path.startsWith('/api/')) return
    if (!hosted) {
      request.actor = await auth.builtin()
      return
    }
    if (isPublic(request.method, path)) return
    const token = cookieToken(request)
    const session = token === undefined ? undefined : await auth.session(token)
    if (session === undefined) throw new UnauthorizedError()
    if (session.actor.must_change_password && !RESTRICTED_OK.has(`${request.method} ${path}`)) {
      throw new UnauthorizedError()
    }
    request.actor = session.actor
    request.sessionId = session.sessionId
  })

  const needHosted = (): void => {
    if (!hosted) throw new NotFoundError('Route not found')
  }
  const actorOf = (request: FastifyRequest): Actor => {
    if (request.actor === null) throw new UnauthorizedError()
    return request.actor
  }

  app.post('/api/auth/sign-in', { schema: { body: SignInBody } }, async (request, reply) => {
    needHosted()
    const { actor, token } = await auth.signIn(request.body.email, request.body.password)
    setCookie(reply, token, SESSION_DAYS * 86_400)
    return { user: actor, mode: 'hosted' as const }
  })

  app.get('/api/auth/me', async (request) => ({
    user: actorOf(request),
    mode: hosted ? ('hosted' as const) : ('local' as const),
  }))

  app.post('/api/auth/sign-out', async (request, reply) => {
    needHosted()
    if (request.sessionId !== null) await auth.signOut(request.sessionId)
    setCookie(reply, '', 0)
    reply.status(204)
  })

  app.post('/api/auth/password', { schema: { body: PasswordBody } }, async (request, reply) => {
    needHosted()
    await auth.changePassword(
      actorOf(request),
      request.sessionId ?? '',
      request.body.current,
      request.body.next,
    )
    reply.status(204)
  })
}
