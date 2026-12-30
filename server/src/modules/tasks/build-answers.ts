/**
 * The owner's answers given while a run was building: files allowed or refused, migrations,
 * questions. Pure: the records come from `plan-history.queries.ts`.
 */
import { chosenText, type ApprovalOption, type BatchQuestion } from '../approvals/approval-rules.js'

export type BuildAnswerKind = 'out_of_plan' | 'migration' | 'question' | 'questions'

/** An answered approval raised in a Build phase. */
export interface BuildApprovalRecord {
  id: string
  runNumber: number
  specVersion: number | null
  kind: BuildAnswerKind
  question: string
  options: ApprovalOption[]
  files: string[] | null
  questions: BatchQuestion[] | null
  /** The stored answer: `{ option_id?, text? }` or `{ answers: [...] }`. */
  answer: unknown
  answeredAt: Date
}

export interface BuildAnswer {
  run: number
  specVersion: number | null
  kind: BuildAnswerKind
  decision: 'allow' | 'refuse' | 'none' | 'answered'
  request: string
  text: string
}

interface StoredAnswer {
  option_id?: string
  text?: string
  question_id?: string
  answers?: StoredAnswer[]
}

const trimmed = (text: string | undefined | null) => (text ?? '').trim()

function entryOf(a: BuildApprovalRecord): Pick<BuildAnswer, 'decision' | 'request' | 'text'> {
  const stored = (a.answer ?? {}) as StoredAnswer
  if (a.kind === 'questions') {
    const given = stored.answers ?? []
    const lines = (a.questions ?? []).map((q, index) => {
      const entry = given.find((candidate) => candidate.question_id === q.id)
      const parts = [
        chosenText(q.options.find((option) => option.id === entry?.option_id)),
        trimmed(entry?.text) === '' ? undefined : trimmed(entry?.text),
      ].filter((part) => part !== undefined)
      return {
        request: `${index + 1}. ${q.question}`,
        text: `${index + 1}. ${parts.length === 0 ? '(no answer)' : parts.join('\n\n')}`,
      }
    })
    return {
      decision: 'answered',
      request: lines.map((l) => l.request).join('\n'),
      text: lines.map((l) => l.text).join('\n'),
    }
  }
  if (a.kind === 'question') {
    const parts = [
      chosenText(a.options.find((option) => option.id === stored.option_id)),
      trimmed(stored.text) === '' ? undefined : trimmed(stored.text),
    ].filter((part) => part !== undefined)
    return { decision: 'answered', request: a.question, text: parts.join('\n\n') }
  }
  return {
    decision:
      stored.option_id === 'allow' ? 'allow' : stored.option_id === 'refuse' ? 'refuse' : 'none',
    request: (a.files ?? []).join(', '),
    text: trimmed(stored.text),
  }
}

/** The Build-time answers, oldest answered first, ties by approval id. */
export function buildAnswers(approvals: BuildApprovalRecord[]): BuildAnswer[] {
  return [...approvals]
    .sort(
      (x, y) =>
        x.answeredAt.getTime() - y.answeredAt.getTime() || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0),
    )
    .map((a) => ({ run: a.runNumber, specVersion: a.specVersion, kind: a.kind, ...entryOf(a) }))
}
