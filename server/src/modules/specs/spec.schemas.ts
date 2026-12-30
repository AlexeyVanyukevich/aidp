import { Type } from 'typebox'
import { NonBlankString, Uuid } from '../../shared/schemas.js'

export const SpecParams = Type.Object({ id: Uuid })
export const ApproveBody = Type.Object(
  {
    note: Type.Optional(Type.String({ maxLength: 4_000 })),
    queue_run: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)
export const SaveSpecBody = Type.Object(
  { body_md: NonBlankString({ maxLength: 100_000 }) },
  { additionalProperties: false },
)
