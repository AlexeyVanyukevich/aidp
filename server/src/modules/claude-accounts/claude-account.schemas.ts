import { Type } from 'typebox'
import { Uuid } from '../../shared/schemas.js'

// Length, blankness and whitespace are checked in the service so a refusal names its field.
export const AddAccountBody = Type.Object(
  { name: Type.String(), token: Type.String() },
  { additionalProperties: false },
)

export const ReplaceTokenBody = Type.Object(
  { token: Type.String() },
  { additionalProperties: false },
)

export const AccountParams = Type.Object({ id: Uuid })
