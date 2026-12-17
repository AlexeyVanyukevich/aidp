import type { SpecCriterion } from '../../shared/vocabulary.js'

/** One line of a verify report's `proofs`: a test written for a criterion, and what proves it. */
export interface ProofEntry {
  criterion: string
  test: string
  proof: 'entry' | 'none'
  build_attempt?: number
  run?: number
}

export interface ProofFinding {
  code:
    | 'missing_proofs'
    | 'unknown_proof_criterion'
    | 'pass_with_unproved_test'
    | 'proof_not_saved'
    | 'proof_is_cannot_run'
  id: string
}

/** The part of a saved build entry the check reads. */
export interface SavedTest {
  name: string
  reason?: 'guards_base' | 'refactor' | 'cannot_run'
}

/** One `build_report` artifact, in save order: its run's number, its Build phase, and its tests. */
export interface SavedTests {
  run: number
  phaseId: string
  attempt: number
  tests: readonly SavedTest[]
}

/** Folded entries, by run number and then build attempt. */
export type FoldedTests = Map<number, Map<number, Map<string, SavedTest>>>

const put = <T>(into: Map<string, T>, key: string, value: T) => {
  into.delete(key)
  into.set(key, value)
}

/**
 * Within one Build phase a later entry for a test name replaces the earlier; phases that share
 * an attempt of a run are folded together, in save order.
 */
export function foldSavedTests(saves: readonly SavedTests[]): FoldedTests {
  const byPhase = new Map<string, SavedTests & { held: Map<string, SavedTest> }>()
  for (const save of saves) {
    const key = `${save.run}:${save.phaseId}`
    const phase = byPhase.get(key) ?? { ...save, held: new Map() }
    byPhase.set(key, phase)
    for (const test of save.tests) put(phase.held, test.name.trim(), test)
  }
  const folded: FoldedTests = new Map()
  for (const phase of byPhase.values()) {
    const attempts = folded.get(phase.run) ?? new Map<number, Map<string, SavedTest>>()
    folded.set(phase.run, attempts)
    const group = attempts.get(phase.attempt) ?? new Map<string, SavedTest>()
    attempts.set(phase.attempt, group)
    for (const [name, test] of phase.held) put(group, name, test)
  }
  return folded
}

const unescapeMarkup = (text: string) =>
  text
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

export interface ProofReport {
  criteria: { id: string; status: 'pass' | 'fail' | 'owner' | 'withdrawn' }[]
  proofs?: readonly ProofEntry[]
}

/**
 * `thisRun` is the number of the run that reports. `required` is set in a delivery run's Verify
 * phase, where a report must carry `proofs`.
 */
export function checkProofs(
  report: ProofReport,
  criteria: readonly SpecCriterion[],
  folded: FoldedTests,
  thisRun: number,
  required: boolean,
): ProofFinding[] {
  const proofs = report.proofs
  if (proofs === undefined) return required ? [{ code: 'missing_proofs', id: 'proofs' }] : []
  const known = new Set(criteria.map((c) => c.id))
  const findings: ProofFinding[] = []
  const unproved = new Map<string, string>()
  for (const proof of proofs) {
    if (!known.has(proof.criterion)) {
      findings.push({ code: 'unknown_proof_criterion', id: proof.criterion })
      continue
    }
    if (proof.proof === 'none') {
      if (!unproved.has(proof.criterion)) unproved.set(proof.criterion, proof.test)
      continue
    }
    const earlier = proof.run === undefined || proof.run < thisRun
    const group = earlier
      ? folded.get(proof.run ?? thisRun)?.get(proof.build_attempt ?? Number.NaN)
      : undefined
    const name = proof.test.trim()
    const found = group?.get(name) ?? group?.get(unescapeMarkup(name))
    if (found === undefined) findings.push({ code: 'proof_not_saved', id: proof.test })
    else if (found.reason === 'cannot_run')
      findings.push({ code: 'proof_is_cannot_run', id: proof.test })
  }
  for (const verdict of report.criteria) {
    const test = unproved.get(verdict.id)
    if (test !== undefined && (verdict.status === 'pass' || verdict.status === 'owner'))
      findings.push({ code: 'pass_with_unproved_test', id: `${verdict.id} ${test}` })
  }
  return findings
}
