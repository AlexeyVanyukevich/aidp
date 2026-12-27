import type { FastifyInstance } from 'fastify'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { Type } from 'typebox'
import { Uuid } from '../../shared/schemas.js'
import { requesterOf } from '../auth/requester.js'
import { MockupService } from './mockup.service.js'

const ProjectParams = Type.Object({ key: Type.String() })
const MockupParams = Type.Object({
  key: Type.String(),
  number: Type.String({ pattern: '^[1-9][0-9]{0,8}$' }),
})
const VariantParams = Type.Object({
  key: Type.String(),
  number: Type.String({ pattern: '^[1-9][0-9]{0,8}$' }),
  variantId: Uuid,
})

/** Lengths are checked by the service, after trimming, so the answer names the field. */
const KitsBody = Type.Object(
  { note: Type.Optional(Type.String()) },
  { additionalProperties: false },
)

const KitChoiceSchema = Type.Union([
  Type.Object({ choice: Type.Literal('plain') }, { additionalProperties: false }),
  Type.Object({ choice: Type.Literal('auto') }, { additionalProperties: false }),
  Type.Object(
    { choice: Type.Literal('suggestion'), suggestion_id: Uuid },
    { additionalProperties: false },
  ),
])

const CreateMockupBody = Type.Object(
  { brief: Type.String(), kit: Type.Optional(KitChoiceSchema) },
  { additionalProperties: false },
)

const MockupKitBody = Type.Object(
  {
    choice: Type.Union([Type.Literal('plain'), Type.Literal('auto'), Type.Literal('suggestion')]),
    suggestion_id: Type.Optional(Uuid),
  },
  { additionalProperties: false },
)

const RoundBody = Type.Object(
  { note: Type.String(), variant_id: Type.Optional(Uuid) },
  { additionalProperties: false },
)

const HelpBody = Type.Object({ mode: Type.Literal('advise') }, { additionalProperties: false })
const KitsRunParams = Type.Object({
  key: Type.String(),
  runNumber: Type.String({ pattern: '^[1-9][0-9]{0,8}$' }),
})

const PickBody = Type.Object({ variant_id: Uuid }, { additionalProperties: false })

const SettleBody = Type.Object(
  {
    outcome: Type.Union([Type.Literal('keep'), Type.Literal('dismiss'), Type.Literal('file')]),
  },
  { additionalProperties: false },
)

export function registerMockups(instance: FastifyInstance): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>()
  const service = new MockupService(app.db, app.bus, app.clock)

  app.post(
    '/api/projects/:key/kit-suggestions',
    { schema: { params: ProjectParams, body: KitsBody } },
    async (request, reply) => {
      const run = await service.requestKits(
        request.params.key,
        request.body.note,
        requesterOf(app, request),
      )
      reply.status(201)
      return run
    },
  )

  app.get('/api/projects/:key/mockups', { schema: { params: ProjectParams } }, async (request) =>
    service.view(request.params.key),
  )

  app.post(
    '/api/projects/:key/mockups',
    { schema: { params: ProjectParams, body: CreateMockupBody } },
    async (request, reply) => {
      const made = await service.create(request.params.key, request.body, requesterOf(app, request))
      reply.status(201)
      return made
    },
  )

  app.put(
    '/api/projects/:key/mockup-kit',
    { schema: { params: ProjectParams, body: MockupKitBody } },
    async (request) => service.setKit(request.params.key, request.body),
  )

  app.get(
    '/api/projects/:key/mockups/:number',
    { schema: { params: MockupParams } },
    async (request) => service.detail(request.params.key, Number(request.params.number)),
  )

  app.get(
    '/api/projects/:key/mockups/:number/variants/:variantId',
    { schema: { params: VariantParams } },
    async (request) =>
      service.variant(request.params.key, Number(request.params.number), request.params.variantId),
  )

  app.post(
    '/api/projects/:key/mockups/:number/rounds',
    { schema: { params: MockupParams, body: RoundBody } },
    async (request, reply) => {
      const made = await service.requestRound(
        request.params.key,
        Number(request.params.number),
        request.body,
        requesterOf(app, request),
      )
      reply.status(201)
      return made
    },
  )

  app.post(
    '/api/projects/:key/mockups/:number/pick',
    { schema: { params: MockupParams, body: PickBody } },
    async (request) =>
      service.pick(request.params.key, Number(request.params.number), request.body.variant_id),
  )

  app.post(
    '/api/projects/:key/mockups/:number/settle',
    { schema: { params: MockupParams, body: SettleBody } },
    async (request) =>
      service.settle(
        request.params.key,
        Number(request.params.number),
        request.body.outcome,
        requesterOf(app, request),
      ),
  )

  app.post(
    '/api/projects/:key/mockups/:number/helps',
    { schema: { params: MockupParams, body: HelpBody } },
    async (request, reply) => {
      reply.status(201)
      return service.askHelp(
        request.params.key,
        Number(request.params.number),
        request.body.mode,
        requesterOf(app, request),
      )
    },
  )

  app.post(
    '/api/projects/:key/kit-suggestions/:runNumber/helps',
    { schema: { params: KitsRunParams, body: HelpBody } },
    async (request, reply) => {
      reply.status(201)
      return service.askKitsHelp(
        request.params.key,
        Number(request.params.runNumber),
        request.body.mode,
        requesterOf(app, request),
      )
    },
  )
}
