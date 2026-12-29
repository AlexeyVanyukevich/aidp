import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { NotFoundError } from '../../shared/errors.js'
import { isHosted } from '../auth/access.js'
import { ClaudeAccountRepository } from './claude-account.repository.js'
import { ClaudeAccountService } from './claude-account.service.js'
import { AccountParams, AddAccountBody, ReplaceTokenBody } from './claude-account.schemas.js'

/**
 * The Claude accounts of a local board. A hosted board neither stores nor sends a Claude
 * credential, so each route answers as one that does not exist.
 */
export function registerClaudeAccounts(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new ClaudeAccountService(
    new ClaudeAccountRepository(app.db),
    app.config.secretsKey,
  )
  const onRequest = async () => {
    if (isHosted(app)) throw new NotFoundError('Route not found')
  }

  app.get('/api/claude-accounts', { onRequest }, async () => service.list())

  app.post(
    '/api/claude-accounts',
    { onRequest, schema: { body: AddAccountBody } },
    async (request, reply) => {
      const added = await service.add(request.body.name, request.body.token)
      reply.status(201)
      return added
    },
  )

  app.put(
    '/api/claude-accounts/:id/token',
    { onRequest, schema: { params: AccountParams, body: ReplaceTokenBody } },
    async (request, reply) => {
      await service.replaceToken(request.params.id, request.body.token)
      reply.status(204)
    },
  )

  app.delete(
    '/api/claude-accounts/:id',
    { onRequest, schema: { params: AccountParams } },
    async (request, reply) => {
      await service.remove(request.params.id)
      reply.status(204)
    },
  )
}
