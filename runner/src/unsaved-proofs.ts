/** One line of a verify report's `proofs`: a test written for a criterion, and what proves it. */
export interface ProofRow {
  criterion: string
  test: string
  proof: 'entry' | 'none'
  build_attempt?: number
  run?: number
}

const unescapeMarkup = (text: string) =>
  text
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

/**
 * The tests a verify report marks `none` that a Build attempt has no entry for, once each, in the
 * report's order. Any saved entry counts, a failing run or a reason of any kind.
 */
export function unsavedProofs(
  proofs: readonly ProofRow[] | undefined,
  entries: readonly { name: string }[],
): string[] {
  const saved = new Set(entries.map((e) => e.name.trim()))
  const out: string[] = []
  for (const row of proofs ?? []) {
    if (row.proof !== 'none') continue
    const name = row.test.trim()
    if (saved.has(name) || saved.has(unescapeMarkup(name)) || out.includes(row.test)) continue
    out.push(row.test)
  }
  return out
}

/** What a Build is told when the attempt has saved no entry for tests Verify marked `none`. */
export const RESUME_INTRO =
  "The last Verify found no saved entry for the tests below. For each one, run it against the base's code as your instructions say, and save its entry with save_build_report:"

export const RESUME_RULES = [
  'Save a test that failed in a run you already made as that failing run, not as a reason.',
  'Use reason guards_base only when the code the test exercises exists on the base.',
  'When a test cannot be run, save it with save_build_report, reason cannot_run, and say why; prose alone is not an entry.',
].join('\n')

/** The resume message: the constant text, then each unsaved test on a line of its own. */
export function resumeMessage(tests: readonly string[]): string {
  return `${RESUME_INTRO}\n${tests.join('\n')}\n\n${RESUME_RULES}`
}
