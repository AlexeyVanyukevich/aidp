import { Type } from 'typebox'

/** `from <= time < to`; each end is an instant, checked by the service. */
export const ReportQuery = Type.Object(
  { from: Type.Optional(Type.String()), to: Type.Optional(Type.String()) },
  { additionalProperties: false },
)
