import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { Type } from 'typebox'
import { NotFoundError } from '../../shared/errors.js'
import { GhFailedError } from '../github/resolver.js'
import { Uuid } from '../../shared/schemas.js'

export function registerPrFiles(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  app.get(
    '/api/runs/:id/files',
    { schema: { params: Type.Object({ id: Uuid }) } },
    async (request) => {
      const run = await app.db
        .selectFrom('runs')
        .innerJoin('tasks', 'tasks.id', 'runs.task_id')
        .innerJoin('projects', 'projects.id', 'tasks.project_id')
        .select(['runs.pr_number', 'projects.id as projectId'])
        .where('runs.id', '=', request.params.id)
        .executeTakeFirst()
      if (run === undefined) throw new NotFoundError('No such run')
      if (run.pr_number === null) return { files: [] }
      try {
        const pulls = await app.github.forProject(run.projectId)
        return { files: await pulls.files(run.pr_number) }
      } catch (error) {
        // An unknown repository, no network, no token: expected outside failures, which the PR
        // tab words itself. Not an internal error, and no stack in the log.
        if (!(error instanceof GhFailedError)) throw error
        app.log.warn(
          { runId: request.params.id, stderr: error.details?.stderr },
          "GitHub did not list the pull request's files",
        )
        return { files: null }
      }
    },
  )
}
