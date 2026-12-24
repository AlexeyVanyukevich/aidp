import { Type } from 'typebox'

export const StartBody = Type.Object(
  { invitation: Type.Optional(Type.String({ maxLength: 200 })) },
  { additionalProperties: false },
)
