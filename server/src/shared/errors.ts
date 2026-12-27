import type { FastifyError, FastifyInstance } from 'fastify'

export abstract class AppError extends Error {
  abstract readonly statusCode: number
  abstract readonly code: string
  readonly details?: Record<string, unknown>

  constructor(message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = new.target.name
    if (details !== undefined) this.details = details
  }
}

export class ValidationError extends AppError {
  readonly statusCode = 400
  readonly code = 'validation_error'
}

/** Every authentication failure is this one, with the same message, whatever went wrong. */
export class UnauthorizedError extends AppError {
  readonly statusCode = 401
  readonly code = 'unauthorized'
  constructor(details?: Record<string, unknown>) {
    super('Missing or invalid credential', details)
  }
}

export class ForbiddenOriginError extends AppError {
  readonly statusCode = 403
  readonly code = 'forbidden_origin'
}

/** A signed-in user may not do this: only a project's owner manages its members. */
export class ForbiddenError extends AppError {
  readonly statusCode = 403
  readonly code = 'forbidden'
}

export class NotFoundError extends AppError {
  readonly statusCode = 404
  readonly code = 'not_found'
}

/** The client's view was stale: re-read and retry. */
export class ConflictError extends AppError {
  readonly statusCode = 409
  readonly code = 'conflict'
}

/** Too many failed attempts from one address; `retryAfter` is seconds, sent as `Retry-After`. */
export class RateLimitedError extends AppError {
  readonly statusCode = 429
  readonly code = 'rate_limited'
  constructor(readonly retryAfter: number) {
    super('Too many attempts. Try again later.')
  }
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      if (error instanceof RateLimitedError)
        void reply.header('retry-after', String(error.retryAfter))
      void reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      })
      return
    }
    if (error.validation) {
      void reply.status(400).send({
        error: 'validation_error',
        message: error.message,
        details: { issues: error.validation },
      })
      return
    }
    if (error.statusCode === 413) {
      void reply.status(413).send({ error: 'payload_too_large', message: error.message })
      return
    }
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      void reply.status(error.statusCode).send({ error: 'bad_request', message: error.message })
      return
    }
    request.log.error({ err: error }, 'unhandled error')
    void reply.status(500).send({ error: 'internal_error', message: 'Internal server error' })
  })
}
