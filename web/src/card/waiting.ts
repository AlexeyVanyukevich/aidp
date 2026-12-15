/** The card's line while its queued run waits for another task's run in the same project. */
export function waitingLine(waiting: { key: string } | null): string | null {
  return waiting === null ? null : `Waiting for ${waiting.key}'s run to finish.`
}
