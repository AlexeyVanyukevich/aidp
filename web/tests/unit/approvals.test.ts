import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/api'
import {
  answerFieldHint,
  answerRefusal,
  answerFieldLabel,
  answerSummary,
  batchAnswer,
  batchAnswerLines,
  batchHeading,
  currentApproval,
  fieldLabel,
  codeLabel,
  headingFor,
  migrationPath,
  optionName,
  unanswered,
  applySuggestion,
  suggestionMessage,
  fillNoteFromReview,
  fillRerunNote,
  defaultRerunPicks,
  type PrReviewResult,
  type FindingPick,
  preSendProblem,
  failureText,
  fillEveryAnswer,
  hasWholeAnswers,
  suggestHeading,
  helpAnnouncement,
  newlyEnded,
  questionHelp,
  singleAnswer,
  type ReviewResult,
} from '../../src/card/approvals'
import {
  actionProblem,
  fileButtonName,
  prStepControl,
  REVIEW_STEP_LABEL,
  rerunNoteFor,
  specStepLock,
  specStepPresent,
  specGateAnswer,
  specRefusal,
  specStepPress,
  specFindings,
  planFindings,
  type PlanReviewResult,
  wordsField,
  unfiledNotice,
  limitSentence,
  noteLimitProblem,
  noteLength,
  prMovedMessage,
} from '../../src/card/approvals'
import { keysFor } from '../../src/stream'
import type { ApprovalView, BatchQuestion, HelpView } from '../../src/types'

const base: ApprovalView = {
  id: 'ap',
  run_id: 'r',
  phase_id: 'p',
  kind: 'question',
  question: 'How many retries?',
  options: [
    { id: 'a', label: 'Three' },
    { id: 'b', label: 'Four', impact: 'Matches the email worker' },
  ],
  recommendation: 'b',
  context_md: null,
  files: null,
  status: 'open',
  answer: null,
  questions: null,
  question_count: 1,
  created_at: '2026-10-20T10:00:00Z',
  answered_at: null,
}

describe('optionName', () => {
  // The mark is in the button's name, not only its look (spec §11).
  it.each([
    ['a', 'Three'],
    ['b', 'Four (recommended)'],
  ])('names option %s "%s"', (id, name) => {
    expect(
      optionName(
        base.options.find((o) => o.id === id)!,
        base.recommendation,
      ),
    ).toBe(name)
  })
})

describe('headingFor', () => {
  it.each([
    ['open', 'Open question'],
    ['expired', 'Unanswered question'],
  ] as const)('heads a %s approval "%s"', (status, heading) => {
    expect(headingFor(status)).toBe(heading)
  })
})

describe('fieldLabel', () => {
  it.each([
    ['question', 'Your answer'],
    ['out_of_plan', 'Your answer'],
    ['plan', 'Changes to ask for'],
  ] as const)('labels the field of a %s "%s"', (kind, label) => {
    expect(fieldLabel(kind)).toBe(label)
  })
})

describe('answerSummary', () => {
  it.each<[string, Partial<ApprovalView>, string]>([
    ['an option', { status: 'answered', answer: { option_id: 'b' } }, 'Four'],
    ['words', { status: 'answered', answer: { text: 'Use five.' } }, 'Use five.'],
    [
      'an option and words',
      { status: 'answered', answer: { option_id: 'a', text: 'With jitter.' } },
      'Three — With jitter.',
    ],
    ['a withdrawn question', { status: 'withdrawn' }, 'Withdrawn: the run was cancelled.'],
  ])('sums up %s', (_name, change, summary) => {
    expect(answerSummary({ ...base, ...change })).toBe(summary)
  })
})

describe('currentApproval', () => {
  const expired = { ...base, status: 'expired' as const }
  it.each<[string, ApprovalView[], 'blocked' | 'needs_approval', string | undefined]>([
    ['an open question', [base], 'needs_approval', 'ap'],
    ['an expired question blocking its card', [expired], 'blocked', 'ap'],
    ['an expired question on a card no longer blocked', [expired], 'needs_approval', undefined],
    ['only answered ones', [{ ...base, status: 'answered' }], 'needs_approval', undefined],
  ])('finds %s', (_name, list, state, id) => {
    expect(currentApproval(list, state)?.id).toBe(id)
  })
})

describe('keysFor approval notices', () => {
  it.each(['approval.requested', 'approval.answered'] as const)(
    'refreshes what %s changes',
    (topic) => {
      expect(keysFor({ topic, taskId: 't' })).toEqual([
        ['approvals', 't'],
        ['approvals', 'open'],
        ['task', 't'],
        ['board'],
      ])
    },
  )
})

// Slice 3 spec §11: a batch, answered whole in one form.
const BATCH: ApprovalView = {
  ...base,
  kind: 'questions',
  question: '2 questions about the spec',
  options: [],
  recommendation: null,
  question_count: 2,
  questions: [
    {
      id: 'q1',
      question: 'How often?',
      options: [
        { id: 'three', label: 'Three times' },
        { id: 'five', label: 'Five times', impact: 'Slower' },
      ],
      recommendation: 'five',
      context_md: null,
    },
    { id: 'q2', question: 'Which errors?', options: [], recommendation: null, context_md: null },
  ],
}
const QUESTIONS = BATCH.questions ?? []

describe('a batch', () => {
  it.each([
    ['open', 'Open questions'],
    ['expired', 'Unanswered questions'],
  ] as const)('is headed, when %s, "%s"', (status, heading) => {
    expect(batchHeading(status)).toBe(heading)
  })

  it('names each answer field by its question’s number, and says when it is optional', () => {
    expect(answerFieldLabel(2)).toBe('Your answer to question 2')
    expect(answerFieldHint(true)).toBe('Optional when you choose an option.')
    expect(answerFieldHint(false)).toBe('Write your answer.')
  })

  it.each<[string, Record<string, { option?: string; text: string }>, number[]]>([
    ['nothing answered', {}, [0, 1]],
    ['an option for the first', { q1: { option: 'five', text: '' } }, [1]],
    ['blank words are no answer', { q1: { option: 'five', text: '' }, q2: { text: '  ' } }, [1]],
    ['both answered', { q1: { text: 'Four' }, q2: { text: 'Only 5xx' } }, []],
  ])('lists what is unanswered: %s', (_name, choices, gaps) => {
    expect(unanswered(QUESTIONS, choices)).toEqual(gaps)
  })

  it('sends each question’s option and words, trimmed, leaving out what is empty', () => {
    expect(
      batchAnswer(QUESTIONS, { q1: { option: 'five', text: ' ' }, q2: { text: ' Only 5xx ' } }),
    ).toEqual({
      answers: [
        { question_id: 'q1', option_id: 'five' },
        { question_id: 'q2', text: 'Only 5xx' },
      ],
    })
  })

  it('lists, once answered, each question with the answer given', () => {
    expect(
      batchAnswerLines({
        ...BATCH,
        status: 'answered',
        answer: {
          answers: [
            { question_id: 'q1', option_id: 'five', text: 'and log it' },
            { question_id: 'q2', text: 'Only 5xx' },
          ],
        },
      }),
    ).toEqual([
      { question: 'How often?', answer: 'Five times — and log it' },
      { question: 'Which errors?', answer: 'Only 5xx' },
    ])
  })
})

describe('a migration request', () => {
  const migration: ApprovalView = {
    ...base,
    kind: 'migration',
    files: ['server/src/db/migrations/004_x.ts'],
  }
  it('has its path, and other kinds have none', () => {
    expect(migrationPath(migration)).toBe('server/src/db/migrations/004_x.ts')
    expect(migrationPath({ ...base, kind: 'out_of_plan', files: ['a.ts'] })).toBeUndefined()
  })
  it('names the code block after the path', () => {
    expect(codeLabel('a/b.ts')).toBe('Contents of a/b.ts')
  })
})

// Helps.
const help = (change: Partial<HelpView>): HelpView => ({
  id: 'h1',
  approval_id: 'a1',
  decision: 'question',
  subject: null,
  question_index: null,
  mode: 'suggest',
  status: 'succeeded',
  result: { mode: 'suggest', option_id: 'b', text: 'Use four.', reasoning: 'r', unsure: 'u' },
  reason: null,
  created_at: '2026-10-20T10:00:00Z',
  ...change,
})

describe('questionHelp', () => {
  it.each<
    [string, HelpView[], 'suggest' | 'explain', { busy: boolean; failure?: string; shown: boolean }]
  >([
    ['nothing asked', [], 'suggest', { busy: false, shown: false }],
    ['a succeeded help shows its result', [help({})], 'suggest', { busy: false, shown: true }],
    [
      'a running help makes its button busy',
      [
        help({ id: 'h2', status: 'running', result: null, created_at: '2026-10-20T10:05:00Z' }),
        help({}),
      ],
      'suggest',
      { busy: true, shown: true },
    ],
    [
      'a failed help gives its reason and keeps the older result',
      [
        help({
          id: 'h2',
          status: 'failed',
          result: null,
          reason: 'no budget',
          created_at: '2026-10-20T10:05:00Z',
        }),
        help({}),
      ],
      'suggest',
      { busy: false, failure: 'no budget', shown: true },
    ],
    ['another mode is its own', [help({})], 'explain', { busy: false, shown: false }],
    [
      'another question is its own',
      [help({ question_index: 1 })],
      'suggest',
      { busy: false, shown: false },
    ],
  ])('%s', (_name, helps, mode, expected) => {
    const state = questionHelp(helps, 'a1', null)[mode]
    expect({ busy: state.busy, shown: state.shown !== undefined, failure: state.failure }).toEqual({
      failure: undefined,
      ...expected,
    })
  })
})

describe('help announcements', () => {
  const batch = { ...base, kind: 'questions' as const, question_count: 3, questions: [] }
  it.each<[string, HelpView, ApprovalView | undefined, string]>([
    [
      'a suggestion in a batch',
      help({ question_index: 1 }),
      batch,
      'Suggested answer ready for question 2 of 3',
    ],
    [
      'an explanation of a single request',
      help({ mode: 'explain' }),
      base,
      'Explanation ready for the open question',
    ],
    [
      'a failure',
      help({ status: 'failed', reason: 'budget' }),
      base,
      'No suggestion for the open question: budget',
    ],
  ])('says %s', (_name, h, approval, text) => {
    expect(helpAnnouncement(h, approval)).toBe(text)
  })

  it('words a failure on the question itself', () => {
    expect(failureText('explain', 'x')).toBe('No explanation: x')
  })

  it('names a help once, when it ends after being seen in flight', () => {
    const seen = new Map<string, string>()
    expect(newlyEnded(seen, [help({ status: 'running', result: null })])).toEqual([])
    expect(newlyEnded(seen, [help({})]).map((h) => h.id)).toEqual(['h1'])
    expect(newlyEnded(seen, [help({})])).toEqual([])
  })

  it('does not announce a help that was already finished when the card opened', () => {
    expect(newlyEnded(new Map(), [help({})])).toEqual([])
  })
})

describe('applySuggestion', () => {
  const result = {
    mode: 'suggest' as const,
    option_id: 'b',
    text: 'Use four.',
    reasoning: 'r',
    unsure: 'u',
  }
  it.each([
    [
      'selects the option and replaces the words',
      'question' as const,
      { option: 'a', text: 'old' },
      result,
      { option: 'b', text: 'Use four.' },
    ],
    [
      'keeps the chosen option when the suggestion has none',
      'question' as const,
      { option: 'a', text: 'old' },
      { ...result, option_id: undefined },
      { option: 'a', text: 'Use four.' },
    ],
    [
      'keeps the words when the suggestion has none',
      'question' as const,
      { text: 'old' },
      { ...result, text: undefined },
      { option: 'b', text: 'old' },
    ],
    [
      'a plan suggestion of words alone clears the option',
      'plan' as const,
      { option: 'approve', text: 'old' },
      { ...result, option_id: undefined },
      { text: 'Use four.' },
    ],
    [
      'a plan suggestion of approve and words chooses approve and sets the words',
      'plan' as const,
      { text: '' },
      { ...result, option_id: 'approve' },
      { option: 'approve', text: 'Use four.' },
    ],
    [
      'a plan suggestion of approve and words replaces typed words',
      'plan' as const,
      { text: 'typed' },
      { ...result, option_id: 'approve' },
      { option: 'approve', text: 'Use four.' },
    ],
    [
      'a plan suggestion of approve alone empties typed words',
      'plan' as const,
      { text: 'typed' },
      { ...result, option_id: 'approve', text: undefined },
      { option: 'approve', text: '' },
    ],
    [
      'a plan suggestion of approve alone chooses approve',
      'plan' as const,
      { text: '' },
      { ...result, option_id: 'approve', text: undefined },
      { option: 'approve', text: '' },
    ],
  ])('%s', (_name, kind, current, suggested, expected) => {
    const { option_id, text, ...rest } = suggested
    const clean = {
      ...rest,
      ...(option_id === undefined ? {} : { option_id }),
      ...(text === undefined ? {} : { text }),
    }
    expect(applySuggestion(kind, current, clean)).toEqual(expected)
  })
})

describe('suggestionMessage', () => {
  const approve = { mode: 'suggest' as const, option_id: 'approve', reasoning: 'r', unsure: 'u' }
  it.each([
    [
      'approve with words',
      'plan' as const,
      { text: '' },
      { ...approve, text: 'Note.' },
      'Approve plan chosen, with the suggested note for the builder.',
    ],
    [
      'approve with words over typed words',
      'plan' as const,
      { text: 'typed' },
      { ...approve, text: 'Note.' },
      'Approve plan chosen, with the suggested note for the builder.',
    ],
    [
      'approve alone over typed words',
      'plan' as const,
      { text: 'typed' },
      approve,
      'Approve plan chosen. The words field is empty.',
    ],
    [
      'approve alone over an empty field',
      'plan' as const,
      { text: '' },
      approve,
      'Approve plan chosen.',
    ],
    [
      'words alone at a plan gate',
      'plan' as const,
      { text: '' },
      { mode: 'suggest' as const, text: 'Add a step.', reasoning: 'r', unsure: 'u' },
      undefined,
    ],
    [
      'an option with words at a question',
      'question' as const,
      { text: 'typed' },
      { ...approve, option_id: 'a', text: 'Because.' },
      undefined,
    ],
  ])('%s', (_name, kind, current, result, expected) => {
    expect(suggestionMessage(kind, current, result)).toBe(expected)
  })
})

describe('preSendProblem', () => {
  it.each([
    [
      'plan with approve and a note',
      'plan' as const,
      { option: 'approve', text: 'note' },
      undefined,
    ],
    [
      'plan with approve and blank words',
      'plan' as const,
      { option: 'approve', text: '  ' },
      undefined,
    ],
    ['plan with words alone', 'plan' as const, { text: 'x' }, undefined],
    [
      'question with an option and words',
      'question' as const,
      { option: 'a', text: 'x' },
      undefined,
    ],
  ])('%s', (_name, kind, choice, expected) => {
    expect(preSendProblem(kind, choice)).toBe(expected)
  })
})

describe('singleAnswer', () => {
  it.each([
    ['an option', { option: 'a', text: '' }, { option_id: 'a' }],
    ['words', { text: ' Use 4 ' }, { text: 'Use 4' }],
    ['both', { option: 'a', text: 'and jitter' }, { option_id: 'a', text: 'and jitter' }],
    ['neither', { text: '  ' }, null],
  ])('sends %s', (_name, choice, expected) => {
    expect(singleAnswer(choice)).toEqual(expected)
  })
})

describe('fillNoteFromReview', () => {
  type Finding = Omit<ReviewResult['findings'][number], 'destination' | 'evidence'> &
    Partial<Pick<ReviewResult['findings'][number], 'destination' | 'evidence'>>
  const review = (findings: Finding[]): ReviewResult => ({
    mode: 'review',
    verdict: 'changes',
    blockers: findings.length,
    findings: findings.map((f) => ({ destination: 'blocker', evidence: 'R1', ...f })),
    unsure: 'The deadline.',
  })
  const retry: Finding = { kind: 'missing', where: 'R1', text: 'No retry limit' }
  const LINE = '- blocker, missing (R1): No retry limit'
  it.each<[string, string, Finding[], string]>([
    ['an empty note', '', [retry], LINE],
    [
      'a whitespace-only note, two findings in order',
      '  \n ',
      [retry, { kind: 'risk', text: 'Slow' }],
      `${LINE}\n- blocker, risk: Slow`,
    ],
    ['a note ending in a blank line', 'Also rename X.\n\n', [retry], `Also rename X.\n\n${LINE}`],
    ['words with no trailing space', 'Also rename X.', [retry], `Also rename X.\n\n${LINE}`],
    ['a note that already holds the lines', LINE, [retry], `${LINE}\n\n${LINE}`],
    [
      'one finding of each kind',
      '',
      [
        { kind: 'missing', text: 'a' },
        { kind: 'contradiction', where: 'R2', text: 'b' },
        { kind: 'uncheckable', text: 'c' },
        { kind: 'risk', where: 'R4', text: 'd' },
      ],
      '- blocker, missing: a\n- blocker, contradiction (R2): b\n- blocker, uncheckable: c\n- blocker, risk (R4): d',
    ],
  ])('fills %s', (_name, note, findings, expected) => {
    expect(fillNoteFromReview(note, review(findings))).toEqual({
      note: expected,
      shortened: 0,
      leftOut: 0,
    })
  })
})

describe('fillNoteFromReview with picks', () => {
  type Finding = Omit<ReviewResult['findings'][number], 'destination' | 'evidence'> &
    Partial<Pick<ReviewResult['findings'][number], 'destination' | 'evidence'>>
  const review = (findings: Finding[]): ReviewResult => ({
    mode: 'review',
    verdict: 'changes',
    blockers: findings.length,
    findings: findings.map((f) => ({ destination: 'blocker', evidence: 'R1', ...f })),
    unsure: 'u',
  })
  const ab = (recommended: number): Finding => ({
    kind: 'missing',
    where: 'R1',
    text: 'X',
    choices: ['A', 'B'],
    recommended,
  })
  const abc: Finding = { ...ab(1), choices: ['A', 'B', 'C'] }
  const plain: Finding = { kind: 'risk', text: 'Slow' }
  const head = '- blocker, missing (R1): X'
  it.each<[string, string, Finding[], FindingPick[], string]>([
    ['the recommended choice picked', '', [ab(0)], [1], `${head}\n  Decision: B`],
    ['the recommended choice picked, no marker', '', [ab(0)], [0], `${head}\n  Decision: A`],
    [
      'as written, recommended first',
      '',
      [ab(0)],
      ['written'],
      `${head}\n  Open choice, ask me: A (recommended); or B`,
    ],
    [
      'as written, recommended last',
      '',
      [ab(1)],
      ['written'],
      `${head}\n  Open choice, ask me: A; or B (recommended)`,
    ],
    [
      'as written, three choices',
      '',
      [abc],
      ['written'],
      `${head}\n  Open choice, ask me: A; B (recommended); or C`,
    ],
    ['no picks', '', [ab(0)], [], `${head}\n  Open choice, ask me: A (recommended); or B`],
    ['a finding without choices as written', '', [plain], ['written'], '- blocker, risk: Slow'],
    [
      'one left out between two',
      '',
      [plain, ab(0), plain],
      ['written', 'out', 'written'],
      '- blocker, risk: Slow\n- blocker, risk: Slow',
    ],
    ['every finding left out', 'Keep this.', [plain, ab(0)], ['out', 'out'], 'Keep this.'],
    ['every finding left out, blank note', '', [plain], ['out'], ''],
    ['a choice after words', 'Words.', [ab(0)], [1], `Words.\n\n${head}\n  Decision: B`],
  ])('fills %s', (_name, note, findings, picks, expected) => {
    expect(fillNoteFromReview(note, review(findings), picks)).toEqual({
      note: expected,
      shortened: 0,
      leftOut: 0,
    })
  })
})

const refused = (details?: Record<string, unknown>) =>
  new ApiError(400, 'validation_error', 'm', details)

describe('answerRefusal', () => {
  const LENGTH = 'The answer is longer than 4,000 characters.'
  it.each([
    [
      'a service not_allowed',
      refused({ field: 'text', findings: [{ field: 'text', code: 'not_allowed' }] }),
      undefined,
    ],
    [
      'a service too_long',
      refused({ field: 'text', findings: [{ field: 'text', code: 'too_long' }] }),
      LENGTH,
    ],
    [
      'a schema maxLength',
      refused({ issues: [{ instancePath: '/text', keyword: 'maxLength' }] }),
      LENGTH,
    ],
    ['a conflict', new ApiError(409, 'conflict', 'm'), undefined],
    ['a server error', new ApiError(500, 'internal', 'm'), undefined],
  ])('maps %s', (_name, error, expected) => {
    expect(answerRefusal(error)).toBe(expected)
  })
})

// The whole-batch suggestion (AIDP-172).

const whole = (change: Partial<HelpView>): HelpView =>
  help({
    id: 'w1',
    mode: 'suggest_all',
    question_index: null,
    result: {
      mode: 'suggest_all',
      answers: [
        { question_id: 'q1', option_id: 'a', reasoning: 'wr1', unsure: 'wu1' },
        { question_id: 'q2', text: 'Words of the whole', reasoning: 'wr2', unsure: 'wu2' },
      ],
    },
    ...change,
  })
const own = (change: Partial<HelpView>): HelpView =>
  help({
    id: 'o1',
    question_index: 1,
    result: { mode: 'suggest', text: 'Own words', reasoning: 'or', unsure: 'ou' },
    ...change,
  })
const T = (minute: number) => `2026-10-20T10:0${minute}:00Z`

describe('questionHelp of a batch question', () => {
  interface Row {
    name: string
    helps: HelpView[]
    busy: boolean
    source: 'own' | 'whole' | undefined
    words: string | undefined
    heading: string | undefined
    failure: string | undefined
  }
  const rows: Row[] = [
    {
      name: 'only a batch answer',
      helps: [whole({})],
      busy: false,
      source: 'whole',
      words: 'Words of the whole',
      heading: 'Suggested with the whole batch',
      failure: undefined,
    },
    {
      name: 'only an own answer',
      helps: [own({})],
      busy: false,
      source: 'own',
      words: 'Own words',
      heading: 'Suggested answer',
      failure: undefined,
    },
    {
      name: 'an own answer newer than the batch’s',
      helps: [whole({ created_at: T(1) }), own({ created_at: T(2) })],
      busy: false,
      source: 'own',
      words: 'Own words',
      heading: 'Suggested answer',
      failure: undefined,
    },
    {
      name: 'a batch answer newer than the own one',
      helps: [own({ created_at: T(1) }), whole({ created_at: T(2) })],
      busy: false,
      source: 'whole',
      words: 'Words of the whole',
      heading: 'Suggested with the whole batch',
      failure: undefined,
    },
    {
      name: 'a newer failed whole-batch help keeps the older answer',
      helps: [
        own({ created_at: T(1) }),
        whole({ id: 'w2', status: 'failed', result: null, reason: 'no budget', created_at: T(2) }),
      ],
      busy: false,
      source: 'own',
      words: 'Own words',
      heading: 'Suggested answer',
      failure: 'no budget',
    },
    {
      name: 'a running whole-batch help makes the button busy',
      helps: [whole({ id: 'w2', status: 'running', result: null, created_at: T(2) })],
      busy: true,
      source: undefined,
      words: undefined,
      heading: undefined,
      failure: undefined,
    },
    {
      name: 'a running own help makes the button busy',
      helps: [own({ id: 'o2', status: 'queued', result: null, created_at: T(2) })],
      busy: true,
      source: undefined,
      words: undefined,
      heading: undefined,
      failure: undefined,
    },
    {
      name: 'another request’s whole-batch help is not this one’s',
      helps: [whole({ approval_id: 'other' })],
      busy: false,
      source: undefined,
      words: undefined,
      heading: undefined,
      failure: undefined,
    },
  ]
  it.each(rows)('$name', (row) => {
    const state = questionHelp(row.helps, 'a1', 1, 'q2').suggest
    const shown = state.shown?.mode === 'suggest' ? state.shown : undefined
    expect({
      busy: state.busy,
      source: state.source,
      words: shown?.text,
      heading: state.source === undefined ? undefined : suggestHeading(state.source),
      failure: state.failure,
    }).toEqual({
      busy: row.busy,
      source: row.source,
      words: row.words,
      heading: row.heading,
      failure: row.failure,
    })
  })

  it('shows a suggestion made of the question’s own answer, with its option', () => {
    const state = questionHelp([whole({})], 'a1', 0, 'q1').suggest
    expect(state.shown).toEqual({
      mode: 'suggest',
      option_id: 'a',
      reasoning: 'wr1',
      unsure: 'wu1',
    })
  })

  it('shows nothing from the batch for a question its result lacks', () => {
    expect(questionHelp([whole({})], 'a1', 2, 'q3').suggest.shown).toBeUndefined()
  })

  it('leaves Explain on its own question only', () => {
    expect(
      questionHelp([whole({ status: 'running', result: null })], 'a1', 1, 'q2').explain.busy,
    ).toBe(false)
  })

  it('leaves a single request out of the batch', () => {
    const state = questionHelp([whole({ status: 'running', result: null })], 'a1', null).suggest
    expect(state.busy).toBe(false)
  })
})

describe('hasWholeAnswers', () => {
  it.each<[string, HelpView[], boolean]>([
    ['no help', [], false],
    ['a succeeded whole-batch help', [whole({})], true],
    ['a failed one', [whole({ status: 'failed', result: null })], false],
    ['an own suggestion', [own({})], false],
    ['another request’s', [whole({ approval_id: 'x' })], false],
  ])('%s', (_name, helps, expected) => {
    expect(hasWholeAnswers(helps, 'a1')).toBe(expected)
  })
})

describe('fillEveryAnswer', () => {
  const questions: BatchQuestion[] = ['q1', 'q2', 'q3', 'q4'].map((id) => ({
    id,
    question: id,
    options: [{ id: 'a', label: 'A' }],
    recommendation: null,
    context_md: null,
  }))
  const suggestion = (id: string, change: Record<string, unknown> = {}) => ({
    mode: 'suggest' as const,
    option_id: 'a',
    text: `Words ${id}`,
    reasoning: 'r',
    unsure: 'u',
    ...change,
  })
  const shown = Object.fromEntries(questions.map((q) => [q.id, suggestion(q.id)]))

  interface Row {
    name: string
    choices: Record<string, { option?: string; text: string }>
    shown?: typeof shown
    filled: string[]
    message: string
    kept: Record<string, { option?: string; text: string }>
  }
  const rows: Row[] = [
    {
      name: 'two answered by hand, one cleared, one untouched',
      choices: {
        q1: { text: 'typed' },
        q2: { option: 'a', text: '' },
        q3: { text: '   ' },
      },
      filled: ['q3', 'q4'],
      message: 'Filled 2 answers; skipped 2 already answered.',
      kept: { q1: { text: 'typed' }, q2: { option: 'a', text: '' } },
    },
    {
      name: 'one left',
      choices: { q1: { text: 'x' }, q2: { text: 'y' }, q3: { text: 'z' } },
      filled: ['q4'],
      message: 'Filled 1 answer; skipped 3 already answered.',
      kept: { q1: { text: 'x' }, q2: { text: 'y' }, q3: { text: 'z' } },
    },
    {
      name: 'every question answered',
      choices: {
        q1: { text: 'x' },
        q2: { text: 'y' },
        q3: { text: 'z' },
        q4: { option: 'a', text: '' },
      },
      filled: [],
      message: 'Every question is already answered; nothing was filled.',
      kept: {
        q1: { text: 'x' },
        q2: { text: 'y' },
        q3: { text: 'z' },
        q4: { option: 'a', text: '' },
      },
    },
    {
      name: 'nothing answered, a newer own answer for q2',
      choices: {},
      shown: { ...shown, q2: suggestion('q2', { option_id: undefined, text: 'Own newer' }) },
      filled: ['q1', 'q2', 'q3', 'q4'],
      message: 'Filled 4 answers; skipped 0 already answered.',
      kept: {},
    },
  ]
  it.each(rows)('$name', (row) => {
    const result = fillEveryAnswer(questions, row.choices, (q) => (row.shown ?? shown)[q.id])
    expect(result.filled).toEqual(row.filled)
    expect(result.message).toBe(row.message)
    for (const [id, kept] of Object.entries(row.kept)) expect(result.choices[id]).toEqual(kept)
    for (const id of row.filled)
      expect(result.choices[id]?.text).toBe((row.shown ?? shown)[id]?.text ?? '')
  })

  it('fills a newer own answer for a question asked again on its own', () => {
    const result = fillEveryAnswer(questions, {}, (q) =>
      q.id === 'q2'
        ? suggestion('q2', { option_id: undefined, text: 'Own newer' })
        : suggestion(q.id),
    )
    expect(result.choices.q2).toEqual({ text: 'Own newer' })
    expect(result.choices.q1).toEqual({ option: 'a', text: 'Words q1' })
  })
})

describe('whole-batch announcements', () => {
  const batch = { ...base, kind: 'questions' as const, question_count: 3, questions: [] }
  it.each<[string, HelpView, string]>([
    ['success', whole({}), 'Suggested answers ready for all 3 questions'],
    [
      'failure',
      whole({ status: 'failed', result: null, reason: 'the helper ended with an error' }),
      'No suggestions for the batch: the helper ended with an error',
    ],
  ])('says %s once for the batch', (_name, h, text) => {
    expect(helpAnnouncement(h, batch)).toBe(text)
    expect(newlyEnded(new Map([[h.id, 'running']]), [h]).map(helpAnnouncement2(batch))).toEqual([
      text,
    ])
  })
  it('words a whole-batch failure on the question itself like a suggestion’s', () => {
    expect(failureText('suggest_all', 'x')).toBe('No suggestion: x')
  })
})

const helpAnnouncement2 = (approval: ApprovalView) => (h: HelpView) => helpAnnouncement(h, approval)

describe('fillNoteFromReview by destination', () => {
  const finding = (
    destination: 'blocker' | 'next_gate' | 'outside',
    extra: Partial<ReviewResult['findings'][number]> = {},
  ): ReviewResult['findings'][number] => ({
    kind: 'risk',
    where: 'Context',
    text: `a ${destination}`,
    destination,
    evidence: 'Context',
    ...extra,
  })
  const result = (findings: ReviewResult['findings']): ReviewResult => ({
    mode: 'review',
    verdict: 'changes',
    blockers: findings.filter((f) => f.destination === 'blocker').length,
    findings,
    unsure: 'u',
  })

  it('names each destination and never writes an outside finding', () => {
    const { note } = fillNoteFromReview(
      '',
      result([finding('blocker'), finding('next_gate'), finding('outside')]),
    )
    expect(note).toBe(
      '- blocker, risk (Context): a blocker\n- next gate, risk (Context): a next_gate',
    )
  })

  it('puts a Decision line under a blocker with a chosen choice', () => {
    const { note } = fillNoteFromReview(
      '',
      result([finding('blocker', { choices: ['A', 'B'], recommended: 0 }), finding('outside')]),
      [1, 'written'],
    )
    expect(note).toBe('- blocker, risk (Context): a blocker\n  Decision: B')
  })
})

describe('fillRerunNote', () => {
  const finding = (
    destination: 'blocker' | 'outside',
    text: string,
  ): PrReviewResult['findings'][number] => ({
    kind: 'bug',
    where: 'a.ts:1',
    text,
    matters: 'm',
    destination,
    evidence: 'a.ts:1',
  })
  const review = (
    commit: string | null,
    ...findings: PrReviewResult['findings']
  ): PrReviewResult => ({
    mode: 'code_review',
    verdict: 'changes',
    blockers: 1,
    findings,
    next_step: 'fix_by_hand',
    reasoning: 'r',
    unsure: 'u',
    commit,
  })
  const at = '2026-11-17T10:30:00.000Z'

  it('begins with the review’s date and commit and lists the chosen findings with evidence', () => {
    const { note: text } = fillRerunNote(
      'Mine.',
      review('0123456789abcdef', finding('blocker', 'Off by one'), finding('outside', 'Elsewhere')),
      at,
      ['in', 'out'],
    )
    expect(text).toBe(
      'Mine.\n\nFrom the pull request review of 2026-11-17 10:30, at commit 0123456789ab:\n- blocker, bug (a.ts:1): Off by one Evidence: a.ts:1',
    )
  })

  it('says unknown when the review has no commit', () => {
    expect(fillRerunNote('', review(null, finding('blocker', 'x')), at, ['in']).note).toContain(
      'at commit unknown:',
    )
  })

  it('leaves the note as it was when nothing is chosen', () => {
    expect(fillRerunNote('Mine.', review(null, finding('outside', 'x')), at, ['out'])).toEqual({
      note: 'Mine.',
      shortened: 0,
      leftOut: 0,
    })
  })

  it('starts blockers at Put in the note and outside findings at Leave out', () => {
    expect(
      defaultRerunPicks(review(null, finding('blocker', 'a'), finding('outside', 'b'))),
    ).toEqual(['in', 'out'])
  })
})

const REVIEW_BASE = {
  mode: 'review' as const,
  verdict: 'changes' as const,
  blockers: 1,
  unsure: 'u',
}
const BLOCK = {
  kind: 'missing' as const,
  where: 'R1',
  text: 'No retry limit',
  destination: 'blocker' as const,
  evidence: 'R1',
}
const NEXT = { ...BLOCK, text: 'Vague wording', destination: 'next_gate' as const }
const OUT = (on_board: { key: string; state: string } | null) => ({
  kind: 'risk' as const,
  text: 'Elsewhere',
  destination: 'outside' as const,
  evidence: 'a.ts:1',
  title: 'Elsewhere',
  on_board,
})

describe('the step labels of Review spec (R3)', () => {
  it('names each step, and none repeats a Spec tab button', () => {
    expect(REVIEW_STEP_LABEL).toEqual({
      approve: 'Approve as it stands',
      approve_with_note: 'Approve with these findings',
      redraft: 'Redraft with these findings',
    })
    for (const label of Object.values(REVIEW_STEP_LABEL))
      expect(['Approve', 'Redraft', 'Use these findings']).not.toContain(label)
  })
})

describe('specStepPresent and specStepLock (R9)', () => {
  it.each<[string, number | null, number | null, boolean]>([
    ['the latest version’s result', 3, 3, true],
    ['an older result', 2, 3, false],
    ['a result with no version', null, 3, false],
  ])('shows a step for %s: %s', (_name, resultVersion, latestVersion, expected) => {
    expect(specStepPresent(resultVersion, latestVersion)).toBe(expected)
  })

  const locks: [string, 'approve' | 'approve_with_note' | 'redraft', object, string | null][] = [
    ['approve is free', 'approve', {}, null],
    ['approve with the radio disabled', 'approve', { canApprove: false }, 'unapprovable'],
    [
      'approve_with_note with the radio disabled',
      'approve_with_note',
      { canApprove: false },
      'unapprovable',
    ],
    ['approve while rephrasing', 'approve', { rephrasing: true }, 'rephrasing'],
    ['redraft is free', 'redraft', {}, null],
    ['redraft with the radio disabled', 'redraft', { canApprove: false }, null],
    ['redraft while rephrasing', 'redraft', { rephrasing: true }, 'rephrasing'],
  ]
  it.each(locks)('%s', (_name, step, change, expected) => {
    expect(specStepLock(step, { canApprove: true, rephrasing: false, ...change })).toBe(expected)
  })
})

describe('specGateAnswer (R5, AC1)', () => {
  it.each<[string, { option?: string; text: string }, object]>([
    [
      'approve with blank words',
      { option: 'approve', text: '   ' },
      { send: true, action: 'approve' },
    ],
    [
      'approve with words',
      { option: 'approve', text: '  keep it small  ' },
      { send: true, action: 'approve', note: 'keep it small' },
    ],
    [
      'no-run approve with blank words',
      { option: 'approve_no_run', text: ' ' },
      { send: true, action: 'approve', queueRun: false },
    ],
    [
      'no-run approve with words',
      { option: 'approve_no_run', text: '  keep it small  ' },
      { send: true, action: 'approve', queueRun: false, note: 'keep it small' },
    ],
    [
      'words with no option',
      { text: '  split it  ' },
      { send: true, action: 'redraft', note: 'split it' },
    ],
    [
      'only spaces with no option',
      { text: '   ' },
      { send: false, message: 'Write what to change, or choose Approve spec.' },
    ],
  ])('%s', (_name, choice, expected) => {
    expect(specGateAnswer(choice)).toEqual(expected)
  })
})

describe('wordsField (R4, AC2)', () => {
  const spec = 'The spec-writer redrafts from these words and the current version.'
  const planner = 'The planner reads this with the approved spec. It does not change the spec.'
  it.each<
    [
      string,
      'spec' | 'plan' | 'question' | 'out_of_plan' | 'migration',
      string | undefined,
      string,
      string | undefined,
    ]
  >([
    ['the spec gate with no option', 'spec', undefined, 'What to change', spec],
    ['the spec gate with Approve spec', 'spec', 'approve', 'Note for the planner', planner],
    [
      'a plan request',
      'plan',
      undefined,
      'Changes to ask for',
      'Sent to the agent as you write it.',
    ],
    [
      'a plan request with Approve plan',
      'plan',
      'approve',
      'Note for the builder',
      'The builder reads this with the approved plan. It does not change the plan or the spec.',
    ],
    ['a question request', 'question', undefined, 'Your answer', undefined],
    [
      'an out-of-plan request with no option',
      'out_of_plan',
      undefined,
      'Your answer',
      'Words alone allow nothing. Choose Allow the change to permit the change.',
    ],
    [
      'a migration request with no option',
      'migration',
      undefined,
      'Your answer',
      'Words alone allow nothing. Choose Allow the migration to permit the migration.',
    ],
    [
      'an out-of-plan request with Allow',
      'out_of_plan',
      'allow',
      'Your answer',
      'Sent to the agent as you write it.',
    ],
    [
      'a migration request with Keep to the plan',
      'migration',
      'refuse',
      'Your answer',
      'Sent to the agent as you write it.',
    ],
  ])('%s', (_name, gate, option, label, hint) => {
    const field = wordsField(gate, option)
    expect(field.label).toBe(label)
    if (hint !== undefined) expect(field.hint).toBe(hint)
  })
})

describe('specFindings (R8, AC3)', () => {
  const res = (findings: object[], blockers: number): ReviewResult =>
    ({ ...REVIEW_BASE, blockers, findings }) as ReviewResult
  const blockerLine = '- blocker, missing (R1): No retry limit'
  const nextLine = '- next gate, missing (R1): Vague wording'
  const rows: {
    name: string
    result: ReviewResult
    choice: { option?: string; text: string }
    picks?: FindingPick[]
    enabled?: boolean
    expected: { choice: { option?: string; text: string }; message: string }
  }[] = [
    {
      name: 'a blocker with Approve spec chosen',
      result: res([BLOCK], 1),
      choice: { option: 'approve', text: 'Mine' },
      expected: {
        choice: { text: `Mine\n\n${blockerLine}` },
        message: 'Findings put in What to change.',
      },
    },
    {
      name: 'next-gate findings only, radio enabled',
      result: res([NEXT], 0),
      choice: { text: '' },
      expected: {
        choice: { option: 'approve', text: nextLine },
        message: 'Findings put in Note for the planner.',
      },
    },
    {
      name: 'next-gate findings only, radio disabled',
      result: res([NEXT], 0),
      choice: { text: '' },
      enabled: false,
      expected: { choice: { text: nextLine }, message: 'Findings put in What to change.' },
    },
    {
      name: 'next-gate findings only, no-run approve chosen',
      result: res([NEXT], 0),
      choice: { option: 'approve_no_run', text: '' },
      expected: {
        choice: { option: 'approve_no_run', text: nextLine },
        message: 'Findings put in Note for the planner.',
      },
    },
    {
      name: 'every finding left out, no option',
      result: res([BLOCK], 1),
      choice: { text: 'Mine' },
      picks: ['out'],
      expected: {
        choice: { text: 'Mine' },
        message: 'Every finding is left out; What to change is unchanged.',
      },
    },
    {
      name: 'every finding left out, Approve spec',
      result: res([NEXT], 0),
      choice: { option: 'approve', text: 'Mine' },
      picks: ['out'],
      expected: {
        choice: { option: 'approve', text: 'Mine' },
        message: 'Every finding is left out; Note for the planner is unchanged.',
      },
    },
  ]
  it.each(rows)('$name', (row) => {
    expect(specFindings(row.choice, row.result, row.picks ?? [], row.enabled ?? true)).toEqual(
      row.expected,
    )
  })
})

describe('planFindings (R12, AC15)', () => {
  const res = (findings: object[], blockers: number): PlanReviewResult =>
    ({ ...REVIEW_BASE, blockers, findings }) as unknown as PlanReviewResult
  const blockerLine = '- blocker, missing (R1): No retry limit'
  const nextLine = '- next gate, missing (R1): Vague wording'
  const rows: {
    name: string
    result: PlanReviewResult
    choice: { option?: string; text: string }
    picks?: FindingPick[]
    expected: { choice: { option?: string; text: string }; message: string }
  }[] = [
    {
      name: 'a blocker with Approve plan chosen',
      result: res([BLOCK], 1),
      choice: { option: 'approve', text: 'Mine' },
      expected: {
        choice: { text: `Mine\n\n${blockerLine}` },
        message: 'Findings put in Changes to ask for.',
      },
    },
    {
      name: 'next-gate findings only, no option',
      result: res([NEXT], 0),
      choice: { text: '' },
      expected: {
        choice: { option: 'approve', text: nextLine },
        message: 'Findings put in Note for the builder.',
      },
    },
    {
      name: 'every finding left out, no option',
      result: res([BLOCK], 1),
      choice: { text: 'Mine' },
      picks: ['out'],
      expected: {
        choice: { text: 'Mine' },
        message: 'Every finding is left out; Changes to ask for is unchanged.',
      },
    },
    {
      name: 'every finding left out, Approve plan',
      result: res([NEXT], 0),
      choice: { option: 'approve', text: 'Mine' },
      picks: ['out'],
      expected: {
        choice: { option: 'approve', text: 'Mine' },
        message: 'Every finding is left out; Note for the builder is unchanged.',
      },
    },
  ]
  it.each(rows)('$name', (row) => {
    expect(planFindings(row.choice, row.result, row.picks ?? [])).toEqual(row.expected)
  })
})

describe('specStepPress (R9, AC4)', () => {
  const res = (findings: object[]): ReviewResult =>
    ({ ...REVIEW_BASE, findings, next_step: 'redraft', reasoning: 'r' }) as ReviewResult
  const rows: {
    name: string
    step: 'approve' | 'approve_with_note' | 'redraft'
    findings: object[]
    picks?: FindingPick[]
    text?: string
    expected: object
  }[] = [
    {
      name: 'approve sends the field’s words as the note',
      step: 'approve',
      findings: [],
      text: ' My words ',
      expected: {
        choice: { option: 'approve', text: ' My words ' },
        send: { send: true, action: 'approve', note: 'My words' },
      },
    },
    {
      name: 'approve_with_note puts the picked lines after the words',
      step: 'approve_with_note',
      findings: [NEXT],
      text: 'Mine',
      expected: {
        choice: { option: 'approve', text: 'Mine\n\n- next gate, missing (R1): Vague wording' },
        send: {
          send: true,
          action: 'approve',
          note: 'Mine\n\n- next gate, missing (R1): Vague wording',
        },
      },
    },
    {
      name: 'redraft puts the picked lines after the words and clears the choice',
      step: 'redraft',
      findings: [BLOCK],
      text: 'Mine',
      expected: {
        choice: { text: 'Mine\n\n- blocker, missing (R1): No retry limit' },
        send: {
          send: true,
          action: 'redraft',
          note: 'Mine\n\n- blocker, missing (R1): No retry limit',
        },
      },
    },
    {
      name: 'approve_with_note with nothing to write sends nothing',
      step: 'approve_with_note',
      findings: [NEXT],
      picks: ['out'],
      expected: {
        choice: { option: 'approve', text: '' },
        send: {
          send: false,
          message: 'Write the note for the planner, or choose Approve spec and press Send answer.',
        },
      },
    },
    {
      name: 'redraft with nothing to write sends nothing',
      step: 'redraft',
      findings: [BLOCK],
      picks: ['out'],
      expected: { choice: { text: '' }, send: { send: false, message: 'Say what to change.' } },
    },
  ]
  it.each(rows)('$name', (row) => {
    expect(
      specStepPress(row.step, res(row.findings), row.picks ?? [], { text: row.text ?? '' }),
    ).toEqual(row.expected)
  })
})

describe('specRefusal (R7)', () => {
  const tooLong = refused({ field: 'note' })
  it.each<[string, 'approve' | 'redraft', unknown, object]>([
    [
      'approve, note too long',
      'approve',
      tooLong,
      { field: 'The note is longer than 4,000 characters.' },
    ],
    [
      'redraft, note too long',
      'redraft',
      refused({ field: 'note', issues: [{ instancePath: '/note', keyword: 'maxLength' }] }),
      { field: 'The note is longer than 4,000 characters.' },
    ],
    [
      'a conflict',
      'approve',
      new ApiError(409, 'conflict', 'm'),
      { problem: 'This card changed meanwhile; its latest state is shown.' },
    ],
    [
      'approve refused by lint',
      'approve',
      refused(),
      { problem: 'The spec cannot be approved until it lints clean and has no open questions.' },
    ],
    [
      'anything else',
      'redraft',
      new ApiError(500, 'internal', 'm'),
      { problem: 'That did not work. Try again.' },
    ],
  ])('%s', (_name, action, error, expected) => {
    expect(specRefusal(action, error)).toEqual(expected)
  })
})

describe('unfiledNotice (R4, AC15)', () => {
  const withOutside = (a: ReturnType<typeof OUT>, b: ReturnType<typeof OUT>) =>
    ({ ...REVIEW_BASE, findings: [a, b], next_step: 'redraft', reasoning: 'r' }) as ReviewResult
  const done = { key: 'AIDP-3', state: 'backlog' }
  it.each([
    [
      'both null',
      withOutside(OUT(null), OUT(null)),
      '2 outside findings not filed; they leave the card with this review.',
    ],
    [
      'one null',
      withOutside(OUT(null), OUT(done)),
      '1 outside finding not filed; it leaves the card with this review.',
    ],
    ['both set', withOutside(OUT(done), OUT(done)), null],
  ])('%s', (_name, result, expected) => {
    expect(unfiledNotice(result)).toBe(expected)
  })
})

describe('fileButtonName (R13)', () => {
  it.each([
    ['the own project', 'A title', undefined, 'AIDP', 'File as a task: A title'],
    ['the own project named', 'A title', 'AIDP', 'AIDP', 'File as a task: A title'],
    ['another project', 'A title', 'CHR', 'AIDP', 'File as a task: A title in CHR'],
  ])('%s', (_name, title, project, own, expected) => {
    expect(fileButtonName(title, project, own)).toBe(expected)
  })
})

describe('prStepControl (R9–R12)', () => {
  const pr = (next_step: string, commit: string | null): PrReviewResult =>
    ({
      mode: 'code_review',
      verdict: 'changes',
      blockers: 1,
      findings: [],
      next_step,
      reasoning: 'r',
      unsure: 'u',
      commit,
      skipped: [],
    }) as unknown as PrReviewResult
  it.each([
    ['merge', 'abc', { kind: 'merge' }],
    ['merge', null, { kind: 'no_commit' }],
    ['merge_and_file', 'abc', { kind: 'merge_and_file' }],
    ['merge_and_file', null, { kind: 'no_commit' }],
    ['rerun_keep', null, { kind: 'rerun', plan: 'keep' }],
    ['rerun_again', 'abc', { kind: 'rerun', plan: 'again' }],
    ['fix_by_hand', 'abc', { kind: 'send_back' }],
    ['fix_by_hand', null, { kind: 'send_back' }],
  ])('%s with commit %s', (step, commit, expected) => {
    expect(prStepControl(pr(step, commit))).toEqual(expected)
  })
})

describe('rerunNoteFor (R11, AC14)', () => {
  it('holds the blocker line and not the outside finding', () => {
    const result = {
      mode: 'code_review',
      verdict: 'changes',
      blockers: 1,
      findings: [
        {
          kind: 'bug',
          where: 'a.ts:1',
          text: 'Off by one',
          matters: 'm',
          destination: 'blocker',
          evidence: 'a.ts:1',
        },
        {
          kind: 'fit',
          where: 'b.ts:2',
          text: 'Stray',
          matters: 'm',
          destination: 'outside',
          evidence: 'b.ts:2',
          title: 'T',
        },
      ],
      next_step: 'rerun_again',
      reasoning: 'r',
      unsure: 'u',
      commit: 'abcdef1234567',
      skipped: [],
    } as unknown as PrReviewResult
    const at = '2026-11-20T10:30:00Z'
    const { note } = rerunNoteFor(result, at)
    expect(note).toBe(fillRerunNote('', result, at, defaultRerunPicks(result)).note)
    expect(note).toContain('Off by one')
    expect(note).not.toContain('Stray')
  })
})

describe('actionProblem (R13)', () => {
  it.each([
    [
      'a duplicate names its key',
      new ApiError(409, 'conflict', 'm', { reason: 'duplicate', key: 'AIDP-3', state: 'ready' }),
      'AIDP-3 (ready) already has this title.',
    ],
    [
      'gh’s reason',
      new ApiError(502, 'gh_failed', 'm', { stderr: 'head branch was modified' }),
      'GitHub did not do it: head branch was modified',
    ],
    [
      'a stale card',
      new ApiError(409, 'conflict', 'm', { reason: 'not_offered' }),
      'This card changed meanwhile; its latest state is shown.',
    ],
    ['anything else', new Error('x'), 'That did not work. Try again.'],
  ])('%s', (_name, error, expected) => {
    expect(actionProblem(error)).toBe(expected)
  })
})

// A note built from findings fits the 4,000 limit (AIDP-261).

const pts = (text: string) => Array.from(text).length
const ASTRAL = '\u{1D49C}'
const lonePair = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const fitFinding = (i: number, text: string, extra: object = {}) => ({
  kind: 'risk' as const,
  where: `w${i}`,
  text,
  destination: 'blocker' as const,
  evidence: 'e',
  ...extra,
})
const fitReview = (findings: object[]): ReviewResult =>
  ({ ...REVIEW_BASE, blockers: findings.length, findings }) as ReviewResult
const headW = (i: number) => `- blocker, risk (w${i}): `

describe('fillNoteFromReview over the limit (R2, R3, R4)', () => {
  it('cuts the longest texts to one length and keeps the short one whole (AC2)', () => {
    const words = 'w'.repeat(500)
    const texts = ['a'.repeat(3000), 'b'.repeat(2000), 'c'.repeat(30)]
    const fit = fillNoteFromReview(words, fitReview(texts.map((t, i) => fitFinding(i, t))))
    const fixed = words.length + 2 + [0, 1, 2].reduce((n, i) => n + headW(i).length, 0) + 2
    const c = Math.floor((4000 - fixed - 30) / 2)
    expect(fit).toEqual({
      note: `${words}\n\n${headW(0)}${'a'.repeat(c - 1)}…\n${headW(1)}${'b'.repeat(c - 1)}…\n${headW(2)}${'c'.repeat(30)}`,
      shortened: 2,
      leftOut: 0,
    })
    expect(pts(fit.note)).toBeLessThanOrEqual(4000)
    expect(fixed + 2 * (c + 1) + 30).toBeGreaterThan(4000)
  })

  it('keeps every head and every line under a finding as in the uncut note (AC3)', () => {
    const a = fitFinding(0, 'a'.repeat(3000), { choices: ['A', 'B'], recommended: 0 })
    const b = fitFinding(1, 'b'.repeat(3000), { choices: ['A', 'B'], recommended: 1 })
    const decision = '\n  Decision: B'
    const open = '\n  Open choice, ask me: A; or B (recommended)'
    const fit = fillNoteFromReview('', fitReview([a, b]), [1, 'written'])
    const fixed = headW(0).length + decision.length + 1 + headW(1).length + open.length
    const c = Math.floor((4000 - fixed) / 2)
    expect(fit.note).toBe(
      `${headW(0)}${'a'.repeat(c - 1)}…${decision}\n${headW(1)}${'b'.repeat(c - 1)}…${open}`,
    )
    expect(fit).toMatchObject({ shortened: 2, leftOut: 0 })
  })

  it('leaves out findings from the last when no cap of 41 fits (AC4)', () => {
    const choices = ['p', 'q', 'r', 's', 't'].map((x) => x.repeat(200))
    const findings = Array.from({ length: 30 }, (_, i) =>
      fitFinding(i, `T${i} ${'x'.repeat(300)}`, { choices, recommended: 0 }),
    )
    const tail = `\n  Open choice, ask me: ${choices[0]} (recommended); ${choices.slice(1, 4).join('; ')}; or ${choices[4]}`
    const per = (i: number) => headW(i).length + tail.length + 41
    let k = 0
    let used = 0
    for (let i = 0; i < 30; i++) {
      const add = per(i) + (k > 0 ? 1 : 0)
      if (used + add > 4000) break
      used += add
      k++
    }
    const fit = fillNoteFromReview('', fitReview(findings))
    const lines = fit.note.split('\n').filter((l) => l.startsWith('- blocker'))
    expect(k).toBeGreaterThan(0)
    expect(k).toBeLessThan(30)
    expect(lines.map((l, i) => l.slice(0, headW(i).length))).toEqual(
      Array.from({ length: k }, (_, i) => headW(i)),
    )
    for (let i = 0; i < 30; i++) expect(fit.note.includes(`(w${i}):`)).toBe(i < k)
    expect(pts(fit.note)).toBeLessThanOrEqual(4000)
    expect(fit.leftOut).toBe(30 - k)
    expect(fit.shortened).toBe(k)
    lines.forEach((l, i) => expect(pts(l.slice(headW(i).length))).toBeGreaterThanOrEqual(41))
  })

  it('returns the owner’s words unchanged when they leave no room', () => {
    const words = 'w'.repeat(4000)
    expect(fillNoteFromReview(words, fitReview([fitFinding(0, 'x'), fitFinding(1, 'y')]))).toEqual({
      note: words,
      shortened: 0,
      leftOut: 2,
    })
  })

  it('splits no surrogate pair, whichever measure counts (AC5)', () => {
    const head = '- blocker, risk (w): '
    const result = fitReview([fitFinding(0, `a${ASTRAL.repeat(4100)}`, { where: 'w' })])
    const byPoints = fillNoteFromReview('', result, [], 'points')
    const byUnits = fillNoteFromReview('', result, [], 'units')
    const cap = 4000 - head.length
    // by points the cut text keeps cap - 1 characters; by units the pair that straddles goes
    expect(byPoints.note).toBe(`${head}a${ASTRAL.repeat(cap - 2)}…`)
    expect(pts(byPoints.note)).toBe(4000)
    expect(byUnits.note).toBe(`${head}a${ASTRAL.repeat(Math.floor((cap - 2) / 2))}…`)
    expect(byUnits.note.length).toBe(3999)
    expect(byUnits.note.endsWith(`${ASTRAL}…`)).toBe(true)
    expect(byPoints.note.endsWith(`${ASTRAL}…`)).toBe(true)
    expect(lonePair.test(byPoints.note)).toBe(false)
    expect(lonePair.test(byUnits.note)).toBe(false)
    expect([byPoints.shortened, byUnits.shortened]).toEqual([1, 1])
  })
})

describe('noteLength (R1)', () => {
  it.each<[string, string, 'points' | 'units', number]>([
    ['ASCII by points', 'abc', 'points', 3],
    ['ASCII by units', 'abc', 'units', 3],
    ['an emoji by points', '😀', 'points', 1],
    ['an emoji by units', '😀', 'units', 2],
  ])('%s', (_name, text, measure, expected) => {
    expect(noteLength(text, measure)).toBe(expected)
  })
})

describe('fillRerunNote over the limit (R2, R3, R4)', () => {
  const at = '2026-11-17T10:30:00.000Z'
  const header = 'From the pull request review of 2026-11-17 10:30, at commit 0123456789ab:'
  const prFinding = (text: string) => ({
    kind: 'bug' as const,
    where: 'a.ts:1',
    text,
    matters: 'm',
    destination: 'blocker' as const,
    evidence: 'a.ts:1',
  })
  const pr = (...findings: object[]) =>
    ({
      mode: 'code_review',
      verdict: 'changes',
      blockers: findings.length,
      findings,
      next_step: 'fix_by_hand',
      reasoning: 'r',
      unsure: 'u',
      commit: '0123456789abcdef',
      skipped: [],
    }) as unknown as PrReviewResult
  const head = '- blocker, bug (a.ts:1): '
  const tail = ' Evidence: a.ts:1'
  it.each([
    ['owner’s words', 'Mine.'],
    ['no words', ''],
  ])('keeps Evidence and the From line whole, with %s (AC6)', (_name, words) => {
    const prefix = words === '' ? `${header}\n` : `${words}\n\n${header}\n`
    const fixed = prefix.length + 2 * (head.length + tail.length) + 1
    const c = Math.floor((4000 - fixed) / 2)
    const fit = fillRerunNote(
      words,
      pr(prFinding('a'.repeat(3000)), prFinding('b'.repeat(3000))),
      at,
      ['in', 'in'],
    )
    expect(fit).toEqual({
      note: `${prefix}${head}${'a'.repeat(c - 1)}…${tail}\n${head}${'b'.repeat(c - 1)}…${tail}`,
      shortened: 2,
      leftOut: 0,
    })
    expect(pts(fit.note)).toBeLessThanOrEqual(4000)
  })

  it('returns the words with every chosen finding left out when they leave no room (AC6)', () => {
    const words = 'w'.repeat(4000)
    expect(
      fillRerunNote(words, pr(prFinding('x'), prFinding('y'), prFinding('z')), at, [
        'in',
        'in',
        'out',
      ]),
    ).toEqual({ note: words, shortened: 0, leftOut: 2 })
  })
})

describe('limitSentence (R5, AC7)', () => {
  it.each<[number, number, string]>([
    [1, 0, 'To fit the 4,000-character limit, 1 finding was shortened.'],
    [2, 0, 'To fit the 4,000-character limit, 2 findings were shortened.'],
    [0, 1, 'To fit the 4,000-character limit, 1 finding was left out.'],
    [0, 3, 'To fit the 4,000-character limit, 3 findings were left out.'],
    [1, 2, 'To fit the 4,000-character limit, 1 finding was shortened and 2 were left out.'],
    [2, 1, 'To fit the 4,000-character limit, 2 findings were shortened and 1 was left out.'],
  ])('(%i shortened, %i left out)', (shortened, leftOut, expected) => {
    expect(limitSentence(shortened, leftOut)).toBe(expected)
  })
})

describe('the findings buttons over the limit (R6, AC8)', () => {
  const longBlock = { ...BLOCK, text: 'x'.repeat(5000) }
  const sentence = 'To fit the 4,000-character limit, 1 finding was shortened.'
  it('specFindings adds the sentence after today’s message', () => {
    const head = '- blocker, missing (R1): '
    const c = 4000 - 4 - 2 - head.length
    expect(specFindings({ text: 'Mine' }, fitReview([longBlock]), [], true)).toEqual({
      choice: { text: `Mine\n\n${head}${'x'.repeat(c - 1)}…` },
      message: `Findings put in What to change. ${sentence}`,
    })
  })
  it('specFindings changes nothing when the limit leaves out every finding', () => {
    const choice = { option: 'approve', text: 'w'.repeat(4000) }
    expect(specFindings(choice, fitReview([{ ...NEXT }]), [], true)).toEqual({
      choice,
      message: 'No finding fits in the 4,000-character limit; Note for the planner is unchanged.',
    })
  })
  it('planFindings fits by UTF-16 units', () => {
    const head = '- blocker, missing (R1): '
    const text = `a${ASTRAL.repeat(3000)}`
    const cap = 4000 - head.length
    const out = planFindings(
      { text: '' },
      fitReview([{ ...BLOCK, text }]) as unknown as PlanReviewResult,
      [],
    )
    expect(out.choice.text).toBe(`${head}a${ASTRAL.repeat(Math.floor((cap - 2) / 2))}…`)
    expect(out.choice.text.length).toBeLessThanOrEqual(4000)
    expect(out.message).toBe(`Findings put in Changes to ask for. ${sentence}`)
  })
  it('planFindings changes nothing when the limit leaves out every finding', () => {
    const choice = { text: 'w'.repeat(4000) }
    expect(planFindings(choice, fitReview([BLOCK]) as unknown as PlanReviewResult, [])).toEqual({
      choice,
      message: 'No finding fits in the 4,000-character limit; Changes to ask for is unchanged.',
    })
  })
})

describe('specStepPress over the limit (R7, AC9)', () => {
  const sentence = 'To fit the 4,000-character limit, 1 finding was shortened.'
  const stop = 'Nothing was sent; check the note and press Send answer.'
  const words = 'w'.repeat(4000)
  const noFit = (label: string) =>
    `No finding fits in the 4,000-character limit; ${label} is unchanged.`
  const tooLong = 'The note is 4,001 characters; at most 4,000 can be sent.'
  const rows: {
    name: string
    step: 'approve' | 'approve_with_note' | 'redraft'
    findings: object[]
    picks?: FindingPick[]
    choice: { option?: string; text: string }
    expected: object
  }[] = [
    {
      name: 'approve_with_note that cut sends nothing and holds the fitted note',
      step: 'approve_with_note',
      findings: [{ ...NEXT, text: 'x'.repeat(5000) }],
      choice: { text: 'Mine' },
      expected: {
        choice: {
          option: 'approve',
          text: `Mine\n\n- next gate, missing (R1): ${'x'.repeat(4000 - 33 - 1)}…`,
        },
        send: {
          send: false,
          notice: true,
          message: `Findings put in Note for the planner. ${sentence} ${stop}`,
        },
      },
    },
    {
      name: 'redraft that cut sends nothing and holds the fitted note',
      step: 'redraft',
      findings: [{ ...BLOCK, text: 'x'.repeat(5000) }],
      choice: { text: 'Mine' },
      expected: {
        choice: { text: `Mine\n\n- blocker, missing (R1): ${'x'.repeat(4000 - 31 - 1)}…` },
        send: {
          send: false,
          notice: true,
          message: `Findings put in What to change. ${sentence} ${stop}`,
        },
      },
    },
    {
      name: 'approve_with_note with every finding left out by the limit',
      step: 'approve_with_note',
      findings: [NEXT],
      choice: { option: 'approve', text: words },
      expected: {
        choice: { option: 'approve', text: words },
        send: { send: false, notice: true, message: noFit('Note for the planner') },
      },
    },
    {
      name: 'redraft with every finding left out by the limit',
      step: 'redraft',
      findings: [BLOCK],
      choice: { text: words },
      expected: {
        choice: { text: words },
        send: { send: false, notice: true, message: noFit('What to change') },
      },
    },
    {
      name: 'approve with words over the limit is refused with the count',
      step: 'approve',
      findings: [],
      choice: { text: 'x'.repeat(4001) },
      expected: {
        choice: { option: 'approve', text: 'x'.repeat(4001) },
        send: { send: false, message: tooLong },
      },
    },
    {
      name: 'approve_with_note with every finding picked out and words over the limit',
      step: 'approve_with_note',
      findings: [NEXT],
      picks: ['out'],
      choice: { text: 'x'.repeat(4001) },
      expected: {
        choice: { option: 'approve', text: 'x'.repeat(4001) },
        send: { send: false, message: tooLong },
      },
    },
    {
      name: 'a note that fits sends as before',
      step: 'redraft',
      findings: [BLOCK],
      choice: { text: 'Mine' },
      expected: {
        choice: { text: 'Mine\n\n- blocker, missing (R1): No retry limit' },
        send: {
          send: true,
          action: 'redraft',
          note: 'Mine\n\n- blocker, missing (R1): No retry limit',
        },
      },
    },
  ]
  it.each(rows)('$name', (row) => {
    const result = {
      ...REVIEW_BASE,
      findings: row.findings,
      next_step: 'redraft',
      reasoning: 'r',
    } as ReviewResult
    expect(specStepPress(row.step, result, row.picks ?? [], row.choice)).toEqual(row.expected)
  })
})

describe('the refusal before sending (R10, AC14)', () => {
  const emoji = '😀'.repeat(2001)
  it.each<[string, 'points' | 'units', string, string | undefined]>([
    [
      '4,001 characters by points',
      'points',
      'x'.repeat(4001),
      'The note is 4,001 characters; at most 4,000 can be sent.',
    ],
    ['exactly 4,000', 'points', 'x'.repeat(4000), undefined],
    ['2,001 emoji by points', 'points', emoji, undefined],
    [
      '2,001 emoji by units',
      'units',
      emoji,
      'The note is 4,002 characters; at most 4,000 can be sent.',
    ],
    [
      'a long note with a thousands separator',
      'points',
      'x'.repeat(12345),
      'The note is 12,345 characters; at most 4,000 can be sent.',
    ],
  ])('noteLimitProblem: %s', (_name, measure, text, expected) => {
    expect(noteLimitProblem(text, measure)).toBe(expected)
  })
  it.each<
    [
      string,
      'plan' | 'question' | 'out_of_plan',
      { option?: string; text: string },
      string | undefined,
    ]
  >([
    [
      'a plan answer of 2,001 emoji',
      'plan',
      { text: emoji },
      'The note is 4,002 characters; at most 4,000 can be sent.',
    ],
    [
      'a plan answer counts the trimmed words',
      'plan',
      { text: ` ${'x'.repeat(4000)} ` },
      undefined,
    ],
    ['a question of 2,001 emoji', 'question', { text: emoji }, undefined],
    ['an out-of-plan answer over the limit', 'out_of_plan', { text: 'x'.repeat(9000) }, undefined],
  ])('preSendProblem: %s', (_name, kind, choice, expected) => {
    expect(preSendProblem(kind, choice)).toBe(expected)
  })
  it('the spec gate counts code points: 2,001 emoji pass, 4,001 characters do not', () => {
    expect(specGateAnswer({ option: 'approve', text: emoji })).toEqual({
      send: true,
      action: 'approve',
      note: emoji,
    })
    expect(specGateAnswer({ text: 'x'.repeat(4001) })).toEqual({
      send: false,
      message: 'The note is 4,001 characters; at most 4,000 can be sent.',
    })
  })
})

describe('rerunNoteFor over the limit (R9, AC12)', () => {
  const at = '2026-11-20T10:30:00Z'
  const long = (text: string) => ({
    kind: 'bug',
    where: 'a.ts:1',
    text,
    matters: 'm',
    destination: 'blocker',
    evidence: 'a.ts:1',
  })
  const result = {
    mode: 'code_review',
    verdict: 'changes',
    blockers: 2,
    findings: [long('a'.repeat(3000)), long('b'.repeat(3000))],
    next_step: 'rerun_again',
    reasoning: 'r',
    unsure: 'u',
    commit: 'abcdef1234567',
    skipped: [],
  } as unknown as PrReviewResult
  it('fits and says so in the moved message', () => {
    const fit = rerunNoteFor(result, at)
    expect(pts(fit.note)).toBeLessThanOrEqual(4000)
    expect(fit).toMatchObject({ shortened: 2, leftOut: 0 })
    expect(prMovedMessage('rerun', 'AIDP-1', fit)).toBe(
      'AIDP-1 re-run; its pull request is closed. To fit the 4,000-character limit, 2 findings were shortened.',
    )
  })
  it.each<['send_back' | 'rerun' | 'merge', string]>([
    ['send_back', 'AIDP-1 sent back with changes.'],
    ['rerun', 'AIDP-1 re-run; its pull request is closed.'],
    ['merge', 'AIDP-1 merged.'],
  ])('%s with nothing cut says what it did and no more', (kind, expected) => {
    expect(prMovedMessage(kind, 'AIDP-1', { note: '', shortened: 0, leftOut: 0 })).toBe(expected)
  })
})
