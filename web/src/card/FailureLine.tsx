/** The state line of a Failed card: why its latest run did not finish. */
export function FailureLine({ reason }: { reason: string }) {
  return <p className="block-reason">The last run did not finish: {reason}.</p>
}

/** What a card announces when it turns Failed while open. */
export const failureAnnouncement = (key: string, reason: string) => `${key} failed: ${reason}`
