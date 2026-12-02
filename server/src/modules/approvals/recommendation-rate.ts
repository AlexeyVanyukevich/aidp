import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'

export type RateKind = 'lone' | 'batch_question' | 'whole_batch'
export type RateCounts = Record<RateKind, { chose: number; total: number }>

export interface RateOptions {
  /** Inclusive lower bound on a help's `created_at`, passed to PostgreSQL as `timestamptz`. */
  since?: string
  /** Exclusive upper bound on a help's `created_at`. */
  before?: string
}

export interface DisagreeingSuggestion {
  helpId: string
  createdAt: Date
  kind: RateKind
  questionId: string | null
  picked: string | null
  recommendation: string
  reasoning: string
}

export interface RateResult {
  counts: RateCounts
  sample: DisagreeingSuggestion[]
}

const SAMPLE_SIZE = 10
const KINDS: RateKind[] = ['batch_question', 'lone', 'whole_batch']

interface Suggestion extends DisagreeingSuggestion {
  chose: boolean
}

interface BatchQuestion {
  id?: unknown
  recommendation?: unknown
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * How often the question helps picked the asking agent's recommendation. Only selects, inside a
 * read-only transaction, so it can run against the board's own database.
 */
export async function countRecommendationChoices(
  db: Kysely<Database>,
  options: RateOptions,
): Promise<RateResult> {
  const rows = await db
    .transaction()
    .setAccessMode('read only')
    .execute((trx) => {
      let query = trx
        .selectFrom('helps')
        .innerJoin('approval_requests', 'approval_requests.id', 'helps.approval_id')
        .select([
          'helps.id',
          'helps.mode',
          'helps.question_index',
          'helps.result',
          'helps.created_at',
          'approval_requests.kind',
          'approval_requests.recommendation',
          'approval_requests.questions',
        ])
        .where('helps.status', '=', 'succeeded')
        .where('helps.mode', 'in', ['suggest', 'suggest_all'])
        .orderBy('helps.created_at', 'desc')
        .orderBy('helps.id', 'desc')
      if (options.since !== undefined)
        query = query.where('helps.created_at', '>=', sql<Date>`${options.since}::timestamptz`)
      if (options.before !== undefined)
        query = query.where('helps.created_at', '<', sql<Date>`${options.before}::timestamptz`)
      return query.execute()
    })

  const suggestions: Suggestion[] = []
  for (const row of rows) {
    const result = row.result as Record<string, unknown> | null
    if (result === null) continue
    const questions = (row.questions ?? []) as BatchQuestion[]
    const add = (
      kind: RateKind,
      recommendation: string | null,
      questionId: string | null,
      picked: string | null,
      reasoning: string | null,
    ) => {
      if (recommendation === null) return
      suggestions.push({
        helpId: row.id,
        createdAt: row.created_at,
        kind,
        questionId,
        picked,
        recommendation,
        reasoning: reasoning ?? '',
        chose: picked === recommendation,
      })
    }
    if (row.mode === 'suggest') {
      if (row.kind === 'questions') {
        const q = row.question_index === null ? undefined : questions[row.question_index]
        add(
          'batch_question',
          str(q?.recommendation),
          str(q?.id),
          str(result.option_id),
          str(result.reasoning),
        )
      } else {
        add('lone', row.recommendation, null, str(result.option_id), str(result.reasoning))
      }
    } else if (Array.isArray(result.answers)) {
      for (const a of result.answers as Record<string, unknown>[]) {
        const id = str(a.question_id)
        const q = questions.find((candidate) => candidate.id === id)
        add('whole_batch', str(q?.recommendation), id, str(a.option_id), str(a.reasoning))
      }
    }
  }

  const counts: RateCounts = {
    lone: { chose: 0, total: 0 },
    batch_question: { chose: 0, total: 0 },
    whole_batch: { chose: 0, total: 0 },
  }
  for (const s of suggestions) {
    counts[s.kind].total += 1
    if (s.chose) counts[s.kind].chose += 1
  }
  const sample = suggestions
    .filter((s) => !s.chose)
    .slice(0, SAMPLE_SIZE)
    .map(({ chose: _chose, ...entry }) => entry)
  return { counts, sample }
}

/** The lines the script prints: a line per kind, the total, then the disagreeing sample. */
export function formatRecommendationRate(result: RateResult): string[] {
  const lines: string[] = []
  let chose = 0
  let total = 0
  for (const kind of KINDS) {
    const c = result.counts[kind]
    if (c.total === 0) continue
    lines.push(`${kind} ${c.chose}/${c.total}`)
    chose += c.chose
    total += c.total
  }
  lines.push(`total ${chose}/${total}`)
  for (const e of result.sample) {
    lines.push(
      `help ${e.helpId} at ${e.createdAt.toISOString()} kind ${e.kind}` +
        `${e.questionId === null ? '' : ` question ${e.questionId}`}` +
        ` picked ${e.picked ?? 'none'} recommended ${e.recommendation}`,
      `reasoning: ${e.reasoning}`,
    )
  }
  return lines
}
