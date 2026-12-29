import { Type } from 'typebox'
import { Uuid } from '../../shared/schemas.js'

/** Every project of the owner, or some of them by key. */
const Projects = Type.Union([
  Type.Literal('all'),
  Type.Array(Type.String({ minLength: 1, maxLength: 20 }), {
    minItems: 1,
    maxItems: 500,
    uniqueItems: true,
  }),
])

// The length of a name is judged once trimmed, by the service; this only bounds the body.
const Name = Type.String({ maxLength: 200 })

export const CreateRunnerBody = Type.Object(
  { name: Name, projects: Projects, allow_untested: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
)

export const UpdateRunnerBody = Type.Object(
  {
    name: Type.Optional(Name),
    projects: Type.Optional(Projects),
    allow_untested: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export const RunnerIdParams = Type.Object({ id: Uuid })
