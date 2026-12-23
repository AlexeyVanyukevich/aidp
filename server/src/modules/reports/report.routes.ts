import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { ProjectKeyParams } from '../projects/project.schemas.js'
import { ReportQuery } from './report.schemas.js'
import { ReportService } from './report.service.js'

export function registerReports(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new ReportService(app.db, app.pullResults)
  app.get(
    '/api/projects/:key/report',
    { schema: { params: ProjectKeyParams, querystring: ReportQuery } },
    async (request) => service.forProject(request.params.key, request.query),
  )
}
