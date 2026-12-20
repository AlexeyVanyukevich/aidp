import { Type } from 'typebox'
import { Uuid } from '../../shared/schemas.js'
import { PROPOSAL_OUTCOMES } from '../../shared/vocabulary.js'

/** The longest focus note, counted after trimming. */
export const NOTE_LIMIT = 1_000

export const IdeaProjectParams = Type.Object({ key: Type.String() })

export const IdeaParams = Type.Object({ key: Type.String(), proposalId: Uuid })

/** The note's length is checked by the service, after trimming, so the answer names `note`. */
export const RequestIdeasBody = Type.Object(
  { note: Type.Optional(Type.String()) },
  { additionalProperties: false },
)

/** `workaround` and `wait` are accepted here and answered `not_offered`: an idea offers neither. */
export const SettleIdeaBody = Type.Object(
  { variant: Type.Union(PROPOSAL_OUTCOMES.map((outcome) => Type.Literal(outcome))) },
  { additionalProperties: false },
)

export const IdeaHelpBody = Type.Object(
  { mode: Type.Literal('advise') },
  { additionalProperties: false },
)
