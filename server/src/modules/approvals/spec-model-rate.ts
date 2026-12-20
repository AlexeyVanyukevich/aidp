import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'

export interface SpecRateOptions {
  /** Inclusive lower bound on a run's `created_at`, passed to PostgreSQL as `timestamptz`. */
  since?: string
  /** Exclusive upper bound on a run's `created_at`. */
  before?: string
}

export interface ModelRate {
  model: string
  runs: number
  tasks: number
  runsPerTask: number
  questions: number
  questionsPerRun: number
  costUsd: number
  costPerRunUsd: number
  unpriced: number
}

export interface SpecPhaseRow {
  id: string
  runId: string
  taskId: string
  model: string
  startedAt: Date
  reportedCost: Record<string, number> | null
}

export interface RequestRow {
  runId: string
  kind: string
  questions: unknown[] | null
}

/** The questions one request asked: a batch's length, a lone question's 1, nothing else. */
function questionsOf(request: RequestRow): number {
  if (request.kind === 'questions') return request.questions?.length ?? 0
  return request.kind === 'question' ? 1 : 0
}

/** Per model of a run's earliest spec phase (ties by phase id), the figures the trial compares. */
export function summarizeSpecRuns(phases: SpecPhaseRow[], requests: RequestRow[]): ModelRate[] {
  const asked = new Map<string, number>()
  for (const r of requests) asked.set(r.runId, (asked.get(r.runId) ?? 0) + questionsOf(r))

  const byRun = new Map<string, SpecPhaseRow[]>()
  for (const p of phases) byRun.set(p.runId, [...(byRun.get(p.runId) ?? []), p])

  const byModel = new Map<
    string,
    { runs: number; tasks: Set<string>; questions: number; cost: number; unpriced: number }
  >()
  for (const [runId, runPhases] of byRun) {
    const first = [...runPhases].sort(
      (a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id.localeCompare(b.id),
    )[0]
    if (first === undefined) continue
    const entry = byModel.get(first.model) ?? {
      runs: 0,
      tasks: new Set<string>(),
      questions: 0,
      cost: 0,
      unpriced: 0,
    }
    entry.runs += 1
    entry.tasks.add(first.taskId)
    entry.questions += asked.get(runId) ?? 0
    for (const p of runPhases) {
      if (p.reportedCost === null) entry.unpriced += 1
      else for (const usd of Object.values(p.reportedCost)) entry.cost += usd
    }
    byModel.set(first.model, entry)
  }

  return [...byModel]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, e]) => ({
      model,
      runs: e.runs,
      tasks: e.tasks.size,
      runsPerTask: e.runs / e.tasks.size,
      questions: e.questions,
      questionsPerRun: e.questions / e.runs,
      costUsd: e.cost,
      costPerRunUsd: e.cost / e.runs,
      unpriced: e.unpriced,
    }))
}

/**
 * Spec runs by the model that wrote them. Only selects, inside a read-only transaction, so it can
 * run against the board's own database.
 */
export async function countSpecRuns(
  db: Kysely<Database>,
  options: SpecRateOptions,
): Promise<ModelRate[]> {
  const { phases, requests } = await db
    .transaction()
    .setAccessMode('read only')
    .execute(async (trx) => {
      let phaseQuery = trx
        .selectFrom('phases')
        .innerJoin('runs', 'runs.id', 'phases.run_id')
        .select([
          'phases.id',
          'phases.run_id',
          'runs.task_id',
          'phases.model',
          'phases.started_at',
          'phases.reported_cost',
        ])
        .where('runs.kind', '=', 'spec')
        .where('phases.name', '=', 'spec')
      let requestQuery = trx
        .selectFrom('approval_requests')
        .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
        .select([
          'approval_requests.run_id',
          'approval_requests.kind',
          'approval_requests.questions',
        ])
        .where('runs.kind', '=', 'spec')
      if (options.since !== undefined) {
        const since = sql<Date>`${options.since}::timestamptz`
        phaseQuery = phaseQuery.where('runs.created_at', '>=', since)
        requestQuery = requestQuery.where('runs.created_at', '>=', since)
      }
      if (options.before !== undefined) {
        const before = sql<Date>`${options.before}::timestamptz`
        phaseQuery = phaseQuery.where('runs.created_at', '<', before)
        requestQuery = requestQuery.where('runs.created_at', '<', before)
      }
      return { phases: await phaseQuery.execute(), requests: await requestQuery.execute() }
    })

  return summarizeSpecRuns(
    phases.map((p) => ({
      id: p.id,
      runId: p.run_id,
      taskId: p.task_id ?? '',
      model: p.model,
      startedAt: p.started_at,
      reportedCost: p.reported_cost,
    })),
    requests.map((r) => ({ runId: r.run_id, kind: r.kind, questions: r.questions })),
  )
}

const two = (n: number) => n.toFixed(2)

/** The lines the script prints: a line per model sorted by name, or `no spec runs`. */
export function formatSpecModelRate(rates: ModelRate[]): string[] {
  if (rates.length === 0) return ['no spec runs']
  return [...rates]
    .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
    .map(
      (r) =>
        `${r.model} runs ${r.runs} tasks ${r.tasks} runs_per_task ${two(r.runsPerTask)}` +
        ` questions ${r.questions} questions_per_run ${two(r.questionsPerRun)}` +
        ` cost_usd ${two(r.costUsd)} cost_per_run_usd ${two(r.costPerRunUsd)} unpriced ${r.unpriced}`,
    )
}
