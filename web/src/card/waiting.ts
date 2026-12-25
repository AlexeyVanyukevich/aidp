import type { WaitingFor } from '../types'

/** The card's line while its queued run waits for other runs of the same project. */
export function waitingLine(waiting: WaitingFor | null): string | null {
  if (waiting === null) return null
  const [first] = waiting.keys
  if (waiting.keys.length === 1) return `Waiting for ${first}'s run to finish.`
  const keys = waiting.keys.join(', ')
  return waiting.one_frees
    ? `Waiting for one of these runs to finish: ${keys}.`
    : `Waiting for runs to finish: ${keys}.`
}
