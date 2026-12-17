/** The paragraph a Build reads when the runner, not Verify, started its round. */
export const REMINDER_TEXT =
  'This round was started by the runner, not by Verify, so no Verify has checked the latest Build’s proof that each test the branch adds or changes was seen failing. Besides fixing what this report names, save that proof with save_build_report for every such test that no entry in the build reports proves, running it against the base’s code as your instructions say.'

const LISTED = 20

/** The reason a run ends with when a Verify failed and no further attempt follows. */
export function verifyFailedReason(
  attempt: number,
  verifyRuns: number,
  criteria: readonly { id: string; status: string }[],
  notes: readonly { status: string }[] = [],
): string {
  const ids = criteria.filter((c) => c.status === 'fail').map((c) => c.id)
  const more = ids.length > LISTED ? `, and ${ids.length - LISTED} more` : ''
  const runs = verifyRuns === 1 ? 'run' : 'runs'
  const dropped = notes.filter((n) => n.status === 'dropped').length
  const droppedText = dropped === 1 ? '1 note point dropped' : `${dropped} note points dropped`
  const failed = `${ids.slice(0, LISTED).join(', ')}${more}`
  const reason =
    dropped === 0 ? failed : ids.length === 0 ? droppedText : `${failed}; ${droppedText}`
  return `verify failed on attempt ${attempt}, after ${verifyRuns} Verify ${runs}: ${reason}`
}

/** The reason a run ends with when a Build started by a failed Verify changed nothing. */
export function unchangedBuildReason(
  buildAttempt: number,
  verifyRuns: number,
  criteria: readonly { id: string; status: string }[],
  summary: string,
  notes: readonly { status: string }[] = [],
): string {
  const failed = verifyFailedReason(buildAttempt - 1, verifyRuns, criteria, notes)
  const text = summary.slice(0, 1000)
  return text === ''
    ? `${failed}; the build on attempt ${buildAttempt} changed nothing and gave no summary`
    : `${failed}; the build on attempt ${buildAttempt} changed nothing: ${text}`
}

/** The reason a title or rephrase run fails with when something outside it refused its process. */
export function refusedReason(
  kind: string,
  refusal: { kind: string; message: string; resets_at: string | null },
): string {
  const reset = refusal.resets_at === null ? '' : ` (resets at ${refusal.resets_at})`
  return `the ${kind} run was refused: ${refusal.kind}: ${refusal.message}${reset}`
}

/** The command and output of the block a Build makes when it stops at its spec's gate. */
export function stoppedBuildBlock(stop: { check: string; result: string; why: string }): {
  command: string
  output: string
} {
  return {
    command: `the Build stopped at its spec’s gate: ${stop.check.slice(0, 200)}`,
    output: `Result: ${stop.result}\nWhy the build stops: ${stop.why}\nResume runs Build again, once what the check needs has changed.`,
  }
}
