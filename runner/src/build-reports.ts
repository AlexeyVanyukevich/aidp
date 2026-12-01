import type { BaseRunEntry, BuildEntry } from './phases/handoff.js'

/** One `build_report` artifact, in save order: the Build phase that saved it, and its entries. */
export interface SavedBuildReport {
  phaseId: string
  attempt: number
  tests: BuildEntry[]
  /** Absent in an artifact saved before base runs existed. */
  base_runs?: BaseRunEntry[]
}

/** A Build attempt's entries, as the handoff shows them. */
export interface BuildReportGroup {
  attempt: number
  tests: BuildEntry[]
  base_runs: BaseRunEntry[]
  /** Set when a save of this attempt came before base runs existed, so its Build may have reported them in prose. */
  legacy?: true
}

/**
 * Folds a run's saved reports: within one Build phase a later entry for the same test name
 * replaces the earlier; phases that share an attempt are folded together; groups run by attempt.
 */
export function foldBuildReports(saves: readonly SavedBuildReport[]): BuildReportGroup[] {
  interface Held {
    tests: Map<string, BuildEntry>
    runs: Map<string, BaseRunEntry>
    legacy: boolean
  }
  const put = <T>(into: Map<string, T>, key: string, value: T) => {
    into.delete(key)
    into.set(key, value)
  }
  const byPhase = new Map<string, Held & { attempt: number }>()
  for (const save of saves) {
    const phase = byPhase.get(save.phaseId) ?? {
      attempt: save.attempt,
      tests: new Map(),
      runs: new Map(),
      legacy: false,
    }
    if (save.base_runs === undefined) phase.legacy = true
    byPhase.set(save.phaseId, phase)
    for (const entry of save.tests) put(phase.tests, entry.name, entry)
    for (const entry of save.base_runs ?? []) put(phase.runs, entry.criterion, entry)
  }
  const byAttempt = new Map<number, Held>()
  for (const phase of byPhase.values()) {
    const group = byAttempt.get(phase.attempt) ?? {
      tests: new Map(),
      runs: new Map(),
      legacy: false,
    }
    if (phase.legacy) group.legacy = true
    byAttempt.set(phase.attempt, group)
    for (const entry of phase.tests.values()) put(group.tests, entry.name, entry)
    for (const entry of phase.runs.values()) put(group.runs, entry.criterion, entry)
  }
  return [...byAttempt]
    .sort(([a], [b]) => a - b)
    .map(([attempt, held]) => ({
      attempt,
      tests: [...held.tests.values()],
      base_runs: [...held.runs.values()],
      ...(held.legacy ? { legacy: true as const } : {}),
    }))
}
