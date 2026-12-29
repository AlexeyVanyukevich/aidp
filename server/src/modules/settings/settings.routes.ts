import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { NotFoundError, UnauthorizedError } from '../../shared/errors.js'
import { isHosted } from '../auth/access.js'
import { UpdateSettingsBody } from './settings.schemas.js'
import { SettingsService } from './settings.service.js'

/** The board-wide settings: read by any signed-in user, written on a local board only. */
export function registerSettings(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new SettingsService(app.db)

  app.get('/api/settings', async (request) => {
    if (!isHosted(app)) return service.get()
    if (request.actor === null) throw new UnauthorizedError()
    return service.get(request.actor.id)
  })

  // A hosted board has no board-wide administrator: its operator changes these from `./run`.
  app.patch(
    '/api/settings',
    {
      onRequest: async () => {
        if (isHosted(app)) throw new NotFoundError('Route not found')
      },
      schema: { body: UpdateSettingsBody },
    },
    async (request) => service.update(request.body),
  )
}
