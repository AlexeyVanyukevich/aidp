import type { FastifyInstance, FastifyRequest } from 'fastify'
import { isHosted } from './access.js'

/** Who made a request: recorded on what it creates, and in `hosted` mode what it may reach. */
export interface Requester {
  /** The acting user; null for work the board starts with no user's request. */
  userId: string | null
  /** In `hosted` mode, the user whose projects bound the request; otherwise undefined. */
  scopedTo: string | undefined
}

export const NO_REQUESTER: Requester = { userId: null, scopedTo: undefined }

export function requesterOf(app: FastifyInstance, request: FastifyRequest): Requester {
  const userId = request.actor?.id ?? null
  return { userId, scopedTo: isHosted(app) && userId !== null ? userId : undefined }
}
