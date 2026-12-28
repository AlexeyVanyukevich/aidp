import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { Type, type Static } from 'typebox'
import { Compile } from 'typebox/compile'
import { isHosted } from '../auth/access.js'
import { requesterOf } from '../auth/requester.js'
import { attachPullRequest } from './attach-pull-request.service.js'
import { HelpActionsService } from '../approvals/help-actions.service.js'
import { ValidationError } from '../../shared/errors.js'
import { Uuid } from '../../shared/schemas.js'
import { CostService } from '../costs/cost.service.js'
import { machineOf, ProjectRepository } from '../projects/project.repository.js'
import { RunRepository } from '../runs/run.repository.js'
import {
  ACTIONS,
  allowFiles,
  cancelRephrase,
  decideSuggestion,
  decideTitle,
  performAction,
  redraft,
  rephraseDescription,
  rephraseTitle,
  stopTitle,
} from './task.actions.js'
import { TaskRepository } from './task.repository.js'
import {
  AcceptSuggestionBody,
  AcceptTitleBody,
  CreateTaskBody,
  PatchTaskBody,
  RerunBody,
  ProjectKeyParams,
  RedraftBody,
  ReorderBody,
  TaskParams,
} from './task.schemas.js'
import { TaskService } from './task.service.js'

const AllowFilesBody = Type.Object(
  { files: Type.Array(Type.String(), { minItems: 1, maxItems: 50 }) },
  { additionalProperties: false },
)

const SendBackBody = Type.Object(
  { note: Type.String({ maxLength: 4_000 }), help_id: Type.Optional(Uuid) },
  { additionalProperties: false },
)
const rerunBody = Compile(RerunBody)

const AttachBody = Type.Object(
  { pull_request: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.String()])) },
  { additionalProperties: false },
)
const attachBody = Compile(AttachBody)

/** A body that may be left out: checked here, not by Fastify, so a missing one is valid. */
function optionalBody(schema: ReturnType<typeof Compile>, body: unknown): unknown {
  const given = body ?? {}
  if (!schema.Check(given)) {
    const first = schema.Errors(given)[0]
    const extra = (first?.params as { additionalProperties?: string[] } | undefined)
      ?.additionalProperties?.[0]
    throw new ValidationError(first?.message ?? 'The body is not valid', {
      field: extra ?? first?.instancePath.replace(/^\//, '') ?? 'body',
    })
  }
  return given
}

export function registerTasks(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new TaskService(
    app.db,
    new TaskRepository(app.db),
    new ProjectRepository(app.db, machineOf(app)),
    new RunRepository(app.db),
    new CostService(app.db),
    app.platform,
    app.github,
    isHosted(app) ? app.clock : null,
  )
  /** The task of the route, as the one asking reads it. */
  const view = (request: FastifyRequest) =>
    service.get((request.params as { id: string }).id, request.actor?.id ?? null)

  app.get('/api/projects/:key/tasks', { schema: { params: ProjectKeyParams } }, async (request) =>
    service.board(request.params.key),
  )

  app.post(
    '/api/projects/:key/tasks',
    { schema: { params: ProjectKeyParams, body: CreateTaskBody } },
    async (request, reply) => {
      reply.status(201)
      return service.create(request.params.key, request.body, request.actor?.id ?? null)
    },
  )

  app.post(
    '/api/projects/:key/tasks/reorder',
    { schema: { params: ProjectKeyParams, body: ReorderBody } },
    async (request) => service.reorder(request.params.key),
  )

  app.get('/api/tasks/:id', { schema: { params: TaskParams } }, async (request) => view(request))

  app.patch(
    '/api/tasks/:id',
    { schema: { params: TaskParams, body: PatchTaskBody } },
    async (request) => service.patch(request.params.id, request.body, request.actor?.id ?? null),
  )

  const ActionParams = Type.Object({
    id: Uuid,
    action: Type.Enum(ACTIONS),
  })
  app.post(
    '/api/tasks/:id/actions/:action',
    { schema: { params: ActionParams } },
    async (request) => {
      await performAction(
        app.db,
        request.params.id,
        request.params.action,
        app.clock(),
        undefined,
        request.actor?.id ?? null,
      )
      return view(request)
    },
  )

  // Re-run takes an optional body: a missing one means "plan again" with no note.
  app.post('/api/tasks/:id/actions/rerun', { schema: { params: TaskParams } }, async (request) => {
    const body = optionalBody(rerunBody, request.body) as Static<typeof RerunBody>
    await performAction(
      app.db,
      request.params.id,
      'rerun',
      app.clock(),
      { plan: body?.plan ?? 'again', note: body?.note ?? null },
      request.actor?.id ?? null,
    )
    return view(request)
  })

  // A static path too: the body is optional, and it answers with the pull request, not the card.
  app.post(
    '/api/tasks/:id/actions/attach-pull-request',
    { schema: { params: TaskParams } },
    async (request) => {
      const body = optionalBody(attachBody, request.body) as Static<typeof AttachBody>
      return attachPullRequest(app.db, app.github, app.log, request.params.id, body.pull_request)
    },
  )

  // Send back: a static path, which wins over `:action`.
  const helpActions = new HelpActionsService(app.db, app.github, app.clock)
  app.post(
    '/api/tasks/:id/actions/send-back',
    { schema: { params: TaskParams, body: SendBackBody } },
    async (request) => {
      const { note, help_id: helpId } = request.body
      if (note.trim() === '') throw new ValidationError('Say what to change', { field: 'note' })
      await helpActions.sendBack(request.params.id, helpId ?? null, note, requesterOf(app, request))
      return view(request)
    },
  )

  app.post(
    '/api/tasks/:id/actions/allow-files',
    { schema: { params: TaskParams, body: AllowFilesBody } },
    async (request) => {
      const files = request.body.files
      await allowFiles(app.db, request.params.id, files, app.clock(), !isHosted(app))
      return view(request)
    },
  )

  // The one action with a body; a static path, so it wins over `:action` (slice 3 spec, §8).
  app.post(
    '/api/tasks/:id/actions/redraft',
    { schema: { params: TaskParams, body: RedraftBody } },
    async (request) => {
      await redraft(
        app.db,
        request.params.id,
        request.body.note,
        app.clock(),
        request.actor?.id ?? null,
      )
      return view(request)
    },
  )

  // The title actions: static paths, which win over `:action`. None moves the card.
  app.post(
    '/api/tasks/:id/actions/rephrase-title',
    { schema: { params: TaskParams } },
    async (request) => {
      await rephraseTitle(app.db, request.params.id, app.clock(), request.actor?.id ?? null)
      return view(request)
    },
  )
  app.post(
    '/api/tasks/:id/actions/stop-title',
    { schema: { params: TaskParams } },
    async (request) => {
      await stopTitle(app.db, request.params.id, app.clock())
      return view(request)
    },
  )
  app.post(
    '/api/tasks/:id/actions/accept-title',
    { schema: { params: TaskParams, body: AcceptTitleBody } },
    async (request) => {
      await decideTitle(app.db, request.params.id, { accept: request.body.title })
      return view(request)
    },
  )
  app.post(
    '/api/tasks/:id/actions/discard-title',
    { schema: { params: TaskParams } },
    async (request) => {
      await decideTitle(app.db, request.params.id, 'discard')
      return view(request)
    },
  )

  // The description actions: static paths too. None moves the card.
  app.post(
    '/api/tasks/:id/actions/rephrase',
    { schema: { params: TaskParams } },
    async (request) => {
      await rephraseDescription(app.db, request.params.id, app.clock(), request.actor?.id ?? null)
      return view(request)
    },
  )
  app.post(
    '/api/tasks/:id/actions/cancel-rephrase',
    { schema: { params: TaskParams } },
    async (request) => {
      await cancelRephrase(app.db, request.params.id, app.clock())
      return view(request)
    },
  )
  app.post(
    '/api/tasks/:id/suggestion/accept',
    { schema: { params: TaskParams, body: AcceptSuggestionBody } },
    async (request) => {
      await decideSuggestion(
        app.db,
        request.params.id,
        { accept: request.body.description_md },
        app.clock(),
      )
      return view(request)
    },
  )
  app.post(
    '/api/tasks/:id/suggestion/discard',
    { schema: { params: TaskParams } },
    async (request) => {
      await decideSuggestion(app.db, request.params.id, 'discard', app.clock())
      return view(request)
    },
  )
}
