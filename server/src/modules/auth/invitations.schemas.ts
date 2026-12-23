import { Type } from 'typebox'
import { Uuid } from '../../shared/schemas.js'

export const InvitationBody = Type.Object(
  { email: Type.String({ maxLength: 320 }) },
  { additionalProperties: false },
)

export const InvitationParams = Type.Object({ key: Type.String(), id: Uuid })

export const AcceptInvitationBody = Type.Object(
  { token: Type.String({ maxLength: 200 }), password: Type.String({ maxLength: 1000 }) },
  { additionalProperties: false },
)
