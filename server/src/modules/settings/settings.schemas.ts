import { Type } from 'typebox'

export const UpdateSettingsBody = Type.Object(
  {
    resume_at_reset: Type.Optional(Type.Boolean()),
    // A whole number above 0: the service names the field in its refusal.
    context_ceiling_tokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
    claude_allow_untested: Type.Optional(Type.Boolean()),
    // Null: no project of the board's own. A key that names no project is refused by the service.
    board_project_key: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  },
  { additionalProperties: false, minProperties: 1 },
)
