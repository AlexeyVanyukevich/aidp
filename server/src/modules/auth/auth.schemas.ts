import { Type } from 'typebox'

export const SignInBody = Type.Object(
  { email: Type.String({ maxLength: 320 }), password: Type.String({ maxLength: 1000 }) },
  { additionalProperties: false },
)

export const PasswordBody = Type.Object(
  { current: Type.String({ maxLength: 1000 }), next: Type.String({ maxLength: 1000 }) },
  { additionalProperties: false },
)

export const AddMemberBody = Type.Object(
  { email: Type.String({ maxLength: 320 }) },
  { additionalProperties: false },
)
