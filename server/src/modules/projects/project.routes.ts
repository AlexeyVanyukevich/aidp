import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { UnauthorizedError } from '../../shared/errors.js'
import { hostOs } from '../../shared/platforms.js'
import { TaskRepository } from '../tasks/task.repository.js'
import { runnerWait } from '../runners/waiting.js'
import { isHosted } from '../auth/access.js'
import { AddMemberBody } from '../auth/auth.schemas.js'
import { machineOf, ProjectRepository } from './project.repository.js'
import { ProjectService } from './project.service.js'
import { StartService } from './start.service.js'
import {
  AddTestCommandBody,
  CreateProjectBody,
  GithubTokenBody,
  LinkBody,
  LessonBody,
  LessonParams,
  LinkParams,
  MemberParams,
  ProjectKeyParams,
  StartBody,
  TestCommandParams,
  UpdateProjectBody,
  UpdateTestCommandBody,
} from './project.schemas.js'

export function registerProjects(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new ProjectService(
    new ProjectRepository(app.db, machineOf(app)),
    app.repoInspector,
    app.repoKeeper,
    app.paths,
    { github: app.github, secretsKey: app.config.secretsKey, log: app.log },
  )

  const actorOf = (request: FastifyRequest) => {
    if (request.actor === null) throw new UnauthorizedError()
    return request.actor
  }
  /** The actor's id in `hosted` mode, where links and lists are scoped to their projects. */
  const scope = (request: FastifyRequest) => (isHosted(app) ? actorOf(request).id : undefined)

  app.get('/api/projects', async (request) => service.list(scope(request)))

  app.post('/api/projects', { schema: { body: CreateProjectBody } }, async (request, reply) => {
    reply.status(201)
    return service.create(request.body, actorOf(request).id)
  })

  app.patch(
    '/api/projects/:key',
    { schema: { params: ProjectKeyParams, body: UpdateProjectBody } },
    async (request) => service.update(request.params.key, request.body),
  )

  app.put(
    '/api/projects/:key/github-token',
    { schema: { params: ProjectKeyParams, body: GithubTokenBody } },
    async (request, reply) => {
      await service.saveGithubToken(request.params.key, request.body.token, scope(request))
      reply.status(204)
    },
  )

  app.delete(
    '/api/projects/:key/github-token',
    { schema: { params: ProjectKeyParams } },
    async (request, reply) => {
      await service.removeGithubToken(request.params.key, scope(request))
      reply.status(204)
    },
  )

  app.post(
    '/api/projects/:key/links',
    { schema: { params: ProjectKeyParams, body: LinkBody } },
    async (request, reply) => {
      await service.addLink(
        request.params.key,
        request.body.target,
        request.body.note,
        scope(request),
      )
      reply.status(201)
      return { key: request.params.key, target: request.body.target, note: request.body.note }
    },
  )

  app.delete(
    '/api/projects/:key/links/:target',
    { schema: { params: LinkParams } },
    async (request, reply) => {
      await service.removeLink(request.params.key, request.params.target, scope(request))
      reply.status(204)
    },
  )

  const tasks = new TaskRepository(app.db)
  const start = new StartService(
    app.db,
    new ProjectRepository(app.db, machineOf(app)),
    tasks,
    app.repoKeeper,
    app.startReads,
    app.clock,
  )

  app.get('/api/projects/:key/start', { schema: { params: ProjectKeyParams } }, async (request) =>
    start.read(request.params.key),
  )

  app.post(
    '/api/projects/:key/start',
    { schema: { params: ProjectKeyParams, body: StartBody } },
    async (request, reply) => {
      const id = await start.start(
        request.params.key,
        request.body.description_md,
        request.actor?.id ?? null,
      )
      reply.status(201)
      const wait = isHosted(app)
        ? await runnerWait(app.db, id, request.actor?.id ?? null, app.clock())
        : null
      return { ...(await tasks.get(id)), host_os: hostOs(app.platform), runner_wait: wait }
    },
  )

  app.get(
    '/api/projects/:key/test-commands',
    { schema: { params: ProjectKeyParams } },
    async (request) => service.testCommands(request.params.key),
  )

  app.post(
    '/api/projects/:key/test-commands',
    { schema: { params: ProjectKeyParams, body: AddTestCommandBody } },
    async (request, reply) => {
      const added = await service.addTestCommand(request.params.key, request.body)
      reply.status(201)
      return added
    },
  )

  app.patch(
    '/api/projects/:key/test-commands/:id',
    { schema: { params: TestCommandParams, body: UpdateTestCommandBody } },
    async (request) =>
      service.updateTestCommand(request.params.key, request.params.id, request.body),
  )

  app.delete(
    '/api/projects/:key/test-commands/:id',
    { schema: { params: TestCommandParams } },
    async (request, reply) => {
      await service.removeTestCommand(request.params.key, request.params.id)
      reply.status(204)
    },
  )

  app.post(
    '/api/projects/:key/lessons',
    { schema: { params: ProjectKeyParams, body: LessonBody } },
    async (request, reply) => {
      const added = await service.addLesson(request.params.key, request.body.text)
      reply.status(201)
      return added
    },
  )

  app.patch(
    '/api/projects/:key/lessons/:id',
    { schema: { params: LessonParams, body: LessonBody } },
    async (request) =>
      service.updateLesson(request.params.key, request.params.id, request.body.text),
  )

  app.delete(
    '/api/projects/:key/lessons/:id',
    { schema: { params: LessonParams } },
    async (request, reply) => {
      await service.removeLesson(request.params.key, request.params.id)
      reply.status(204)
    },
  )

  app.get('/api/projects/:key/members', { schema: { params: ProjectKeyParams } }, async (request) =>
    service.members(request.params.key),
  )

  app.post(
    '/api/projects/:key/members',
    { schema: { params: ProjectKeyParams, body: AddMemberBody } },
    async (request, reply) => {
      const added = await service.addMember(
        request.params.key,
        actorOf(request).id,
        request.body.email,
      )
      reply.status(201)
      return added
    },
  )

  app.get(
    '/api/projects/:key/members/:userId/unfinished-runs',
    { schema: { params: MemberParams } },
    async (request) =>
      service.unfinishedRuns(
        app.db,
        request.params.key,
        actorOf(request).id,
        request.params.userId,
      ),
  )

  app.delete(
    '/api/projects/:key/members/:userId',
    { schema: { params: MemberParams } },
    async (request, reply) => {
      await service.removeMember(
        request.params.key,
        actorOf(request).id,
        request.params.userId,
        isHosted(app) ? { db: app.db, now: app.clock() } : undefined,
      )
      reply.status(204)
    },
  )
}
