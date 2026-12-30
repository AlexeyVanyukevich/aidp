import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { buildAnswers, type BuildAnswer, type BuildApprovalRecord } from './build-answers.js'
import { planToKeep, type PlanApprovalRecord, type PlanRecord } from './plan-history.js'

function withdrawnOf(data: unknown): { criterion: string; answer: string }[] {
  const list = (data as { withdrawn?: unknown } | null)?.withdrawn
  if (!Array.isArray(list)) return []
  return list.flatMap((entry: unknown) => {
    const { criterion, answer } = (entry ?? {}) as { criterion?: unknown; answer?: unknown }
    return typeof criterion === 'string' && typeof answer === 'string'
      ? [{ criterion, answer }]
      : []
  })
}

/** Every plan of a task's delivery runs, and every `plan` approval the owner answered. */
export async function loadPlanHistory(
  db: Kysely<Database>,
  taskId: string,
): Promise<{ plans: PlanRecord[]; approvals: PlanApprovalRecord[] }> {
  const plans = await db
    .selectFrom('artifacts')
    .innerJoin('runs', 'runs.id', 'artifacts.run_id')
    .select([
      'artifacts.id',
      'artifacts.run_id',
      'artifacts.body_md',
      'artifacts.data',
      'artifacts.copied_from_run',
      'artifacts.created_at',
      'runs.number',
      'runs.spec_version',
    ])
    .where('runs.task_id', '=', taskId)
    .where('runs.kind', '=', 'delivery')
    .where('artifacts.kind', '=', 'plan')
    .orderBy('artifacts.created_at')
    .execute()
  const approvals = await db
    .selectFrom('approval_requests')
    .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
    .select([
      'approval_requests.id',
      'approval_requests.run_id',
      'approval_requests.context_md',
      'approval_requests.answer',
      'approval_requests.answered_at',
      'runs.number',
      'runs.spec_version',
    ])
    .where('runs.task_id', '=', taskId)
    .where('runs.kind', '=', 'delivery')
    .where('approval_requests.kind', '=', 'plan')
    .where('approval_requests.status', '=', 'answered')
    .execute()
  return {
    plans: plans.map((row) => ({
      id: row.id,
      runId: row.run_id,
      runNumber: row.number,
      specVersion: row.spec_version,
      createdAt: row.created_at,
      bodyMd: row.body_md,
      confidence: (row.data as { confidence?: string } | null)?.confidence ?? null,
      copiedFromRun: row.copied_from_run,
      withdrawn: withdrawnOf(row.data),
    })),
    approvals: approvals.map((row) => ({
      id: row.id,
      runId: row.run_id,
      runNumber: row.number,
      specVersion: row.spec_version,
      contextMd: row.context_md,
      optionId: (row.answer as { option_id?: string } | null)?.option_id ?? null,
      answerText: (row.answer as { text?: string } | null)?.text ?? null,
      answeredAt: row.answered_at ?? new Date(0),
    })),
  }
}

/**
 * The owner's answers to every `out_of_plan`, `migration`, `question` and `questions` request
 * raised in a Build phase of a delivery run of this task, oldest answered first.
 */
export async function loadBuildAnswers(
  db: Kysely<Database>,
  taskId: string,
): Promise<BuildAnswer[]> {
  const rows = await db
    .selectFrom('approval_requests')
    .innerJoin('runs', 'runs.id', 'approval_requests.run_id')
    .innerJoin('phases', 'phases.id', 'approval_requests.phase_id')
    .select([
      'approval_requests.id',
      'approval_requests.kind',
      'approval_requests.question',
      'approval_requests.options',
      'approval_requests.files',
      'approval_requests.questions',
      'approval_requests.answer',
      'approval_requests.answered_at',
      'runs.number',
      'runs.spec_version',
    ])
    .where('runs.task_id', '=', taskId)
    .where('runs.kind', '=', 'delivery')
    .where('phases.name', '=', 'build')
    .where('approval_requests.kind', 'in', ['out_of_plan', 'migration', 'question', 'questions'])
    .where('approval_requests.status', '=', 'answered')
    .execute()
  const records: BuildApprovalRecord[] = rows.map((row) => ({
    id: row.id,
    runNumber: row.number,
    specVersion: row.spec_version,
    kind: row.kind as BuildApprovalRecord['kind'],
    question: row.question,
    options: row.options as BuildApprovalRecord['options'],
    files: row.files,
    questions: row.questions as BuildApprovalRecord['questions'],
    answer: row.answer,
    answeredAt: row.answered_at ?? new Date(0),
  }))
  return buildAnswers(records)
}

/** The plan a Re-run of this task would keep, on the spec version its new run would carry. */
export async function planToKeepFor(
  db: Kysely<Database>,
  taskId: string,
): Promise<PlanRecord | undefined> {
  const spec = await db
    .selectFrom('specs')
    .select('version')
    .where('task_id', '=', taskId)
    .where('status', '=', 'approved')
    .orderBy('version', 'desc')
    .executeTakeFirst()
  if (spec === undefined) return undefined
  const { plans, approvals } = await loadPlanHistory(db, taskId)
  return planToKeep(plans, approvals, spec.version)
}
