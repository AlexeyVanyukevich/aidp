import type { ArtifactView, PhaseView } from '../types'

export interface Stub {
  file: string
  name?: string
  kept: 'stubbed' | 'whole' | 'partial'
  removed?: string
}
export interface FailingRun {
  name: string
  command: string
  way: 'before_code' | 'against_base'
  failing_line: string
  stubs: Stub[]
  changed_assertions: boolean
}
export interface Reason {
  name: string
  reason: 'guards_base' | 'refactor' | 'cannot_run'
  why: string
  changed_assertions: boolean
}
export type TestEntry = FailingRun | Reason
export interface BaseRun {
  criterion: string
  command: string
  base_commit: string
  runs: number
  passed: number
  failed: number
  quoted_lines: string[]
}
export interface BuildReportGroup {
  attempt: number
  tests: TestEntry[]
  base_runs: BaseRun[]
}

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number'

function stubOf(v: unknown): Stub | undefined {
  if (!isRec(v) || !isStr(v.file)) return undefined
  if (v.kept !== 'stubbed' && v.kept !== 'whole' && v.kept !== 'partial') return undefined
  if (v.name !== undefined && !isStr(v.name)) return undefined
  const name = v.name === undefined ? {} : { name: v.name }
  if (v.kept !== 'partial') return { file: v.file, kept: v.kept, ...name }
  if (!isStr(v.removed)) return undefined
  return { file: v.file, kept: v.kept, ...name, removed: v.removed }
}

function testOf(v: unknown): TestEntry | undefined {
  if (!isRec(v) || !isStr(v.name)) return undefined
  const changed = v.changed_assertions === true
  if (
    isStr(v.command) &&
    isStr(v.failing_line) &&
    (v.way === 'before_code' || v.way === 'against_base')
  )
    return {
      name: v.name,
      command: v.command,
      way: v.way,
      failing_line: v.failing_line,
      stubs: Array.isArray(v.stubs)
        ? v.stubs.flatMap((s) => {
            const stub = stubOf(s)
            return stub === undefined ? [] : [stub]
          })
        : [],
      changed_assertions: changed,
    }
  if (
    isStr(v.why) &&
    (v.reason === 'guards_base' || v.reason === 'refactor' || v.reason === 'cannot_run')
  )
    return { name: v.name, reason: v.reason, why: v.why, changed_assertions: changed }
  return undefined
}

function baseRunOf(v: unknown): BaseRun | undefined {
  if (
    !isRec(v) ||
    !isStr(v.criterion) ||
    !isStr(v.command) ||
    !isStr(v.base_commit) ||
    !isNum(v.runs) ||
    !isNum(v.passed) ||
    !isNum(v.failed) ||
    !Array.isArray(v.quoted_lines) ||
    !v.quoted_lines.every(isStr)
  )
    return undefined
  return {
    criterion: v.criterion,
    command: v.command,
    base_commit: v.base_commit,
    runs: v.runs,
    passed: v.passed,
    failed: v.failed,
    quoted_lines: v.quoted_lines,
  }
}

const put = <T>(into: Map<string, T>, key: string, value: T) => {
  into.delete(key)
  into.set(key, value)
}

/**
 * Folds a run's `build_report` artifacts as the runner does: within one Build phase a later entry
 * for the same test name (or base-run criterion) replaces the earlier; phases that share an attempt
 * are folded together, in the order of their first saved artifact; groups run by attempt.
 */
export function buildReportGroups(
  phases: readonly PhaseView[],
  artifacts: readonly ArtifactView[],
): BuildReportGroup[] {
  const attemptOf = new Map(phases.map((p) => [p.id, p.attempt]))
  const byPhase = new Map<
    string,
    { attempt: number; tests: Map<string, TestEntry>; runs: Map<string, BaseRun> }
  >()
  for (const artifact of artifacts) {
    if (artifact.kind !== 'build_report' || artifact.phase_id === null) continue
    const attempt = attemptOf.get(artifact.phase_id)
    if (attempt === undefined) continue
    const held = byPhase.get(artifact.phase_id) ?? {
      attempt,
      tests: new Map(),
      runs: new Map(),
    }
    byPhase.set(artifact.phase_id, held)
    if (!isRec(artifact.data)) continue
    if (Array.isArray(artifact.data.tests))
      for (const raw of artifact.data.tests) {
        const entry = testOf(raw)
        if (entry !== undefined) put(held.tests, entry.name, entry)
      }
    if (Array.isArray(artifact.data.base_runs))
      for (const raw of artifact.data.base_runs) {
        const entry = baseRunOf(raw)
        if (entry !== undefined) put(held.runs, entry.criterion, entry)
      }
  }
  const byAttempt = new Map<number, { tests: Map<string, TestEntry>; runs: Map<string, BaseRun> }>()
  for (const held of byPhase.values()) {
    const group = byAttempt.get(held.attempt) ?? { tests: new Map(), runs: new Map() }
    byAttempt.set(held.attempt, group)
    for (const entry of held.tests.values()) put(group.tests, entry.name, entry)
    for (const entry of held.runs.values()) put(group.runs, entry.criterion, entry)
  }
  return [...byAttempt]
    .sort(([a], [b]) => a - b)
    .map(([attempt, g]) => ({
      attempt,
      tests: [...g.tests.values()],
      base_runs: [...g.runs.values()],
    }))
    .filter((g) => g.tests.length > 0 || g.base_runs.length > 0)
}
