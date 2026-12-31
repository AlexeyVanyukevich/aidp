import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { keptPlanLine } from '../../src/card/timeline'
import {
  actionsFor,
  allowFilesOffered,
  blockParts,
  blockText,
  decisionsFor,
  initialTab,
  stateAnnouncement,
} from '../../src/card/blocks'
import type { Block, TaskState, TaskView } from '../../src/types'

describe('blockText', () => {
  // The words of the slice 2 spec's §8 table.
  it.each<[Block, string]>([
    [{ cause: 'runner_lost', stage: 'build' }, 'The runner stopped sending heartbeats.'],
    [
      {
        cause: 'step_failed',
        stage: 'push',
        command: 'git push -u origin board/PAY-1-r1',
        output: 'x',
      },
      'This step failed: git push -u origin board/PAY-1-r1',
    ],
    [{ cause: 'runner_stopped', stage: 'verify' }, 'The runner was stopped during Verify.'],
    [{ cause: 'runner_stopped', stage: 'tests' }, 'The runner was stopped during the tests.'],
    [{ cause: 'runner_stopped', stage: 'spec' }, 'The runner was stopped during the draft.'],
    [
      { cause: 'runner_stopped', stage: 'pr' },
      'The runner was stopped while opening the pull request.',
    ],
    [
      { cause: 'approval_expired', stage: 'build' },
      'The question went unanswered for 48 hours. Answer it in Approvals.',
    ],
  ])('says why: %j', (block, text) => {
    expect(blockText(block)).toBe(text)
  })
})

describe('actionsFor', () => {
  const none = {
    markDone: false,
    resume: false,
    cancel: false,
    rerun: false,
    rerunKeep: false,
    redraft: false,
    startRun: false,
  }
  it.each<[TaskState, Block | null, Partial<typeof none>]>([
    ['backlog', null, { markDone: true }],
    // A draft is cancelled as a run is; its card goes back where it came from (slice 3, §4).
    ['spec_draft', null, { cancel: true }],
    ['spec_review', null, { markDone: true }],
    // A Ready card with a queued run (the default) offers Cancel run and Mark done.
    ['ready', null, { cancel: true, markDone: true }],
    ['running', null, { cancel: true }],
    ['needs_approval', null, { cancel: true }],
    ['blocked', { cause: 'runner_lost', stage: 'build' }, { resume: true, cancel: true }],
    ['blocked', { cause: 'step_failed', stage: 'push' }, { resume: true, cancel: true }],
    ['blocked', { cause: 'runner_stopped', stage: 'verify' }, { resume: true, cancel: true }],
    // An expired question is answered, not resumed past (spec §2).
    ['blocked', { cause: 'approval_expired', stage: 'build' }, { cancel: true }],
    ['review', null, { markDone: true }],
    ['failed', null, { markDone: true, rerun: true, redraft: true }],
    ['done', null, {}],
  ])('offers on a %s card (%j)', (state, block, offered) => {
    expect(actionsFor(state, block)).toEqual({ ...none, ...offered })
  })
})

// AC12: a Ready card that awaits a start offers Start run, not Cancel run.
describe('actionsFor on a Ready card', () => {
  it.each<[string, boolean, boolean, object]>([
    ['a start awaited', true, false, { markDone: true, startRun: true, cancel: false }],
    ['a queued run', false, false, { markDone: true, startRun: false, cancel: true }],
    ['a queued run that continues a pull request', false, true, { markDone: false, cancel: true }],
  ])('with %s offers %j', (_name, awaiting, continuing, expected) => {
    expect(actionsFor('ready', null, null, awaiting, continuing)).toMatchObject(expected)
  })
  it.each([true, false])('decisionsFor offers mark_done on Ready (%s)', () => {
    expect(decisionsFor('ready', null, 0, false)).toContain('mark_done')
  })
  it('decisionsFor offers no mark_done on a Ready card whose queued run continues a pull request', () => {
    expect(decisionsFor('ready', null, 0, false, true)).not.toContain('mark_done')
  })
})

// AC4: a Failed card always offers planning again, and keeping only when there is a plan.
describe('actionsFor on a Failed card', () => {
  it.each([
    [{ run: 1 }, { rerun: true, rerunKeep: true }],
    [null, { rerun: true, rerunKeep: false }],
  ])('with plan to keep %j offers %j', (planToKeep, expected) => {
    expect(actionsFor('failed', null, planToKeep)).toMatchObject(expected)
  })
})

describe('keptPlanLine', () => {
  it.each([
    [[{ kind: 'plan', copied_from_run: 1 }], 'Plan kept from run 1'],
    [[{ kind: 'plan', copied_from_run: null }], null],
    [[], null],
  ])('%j says %j', (artifacts, line) => {
    expect(keptPlanLine({ artifacts })).toBe(line)
  })
})

describe('initialTab', () => {
  it.each<[TaskState, Block | null, string]>([
    ['needs_approval', null, 'approvals'],
    ['blocked', { cause: 'approval_expired', stage: 'build' }, 'approvals'],
    ['blocked', { cause: 'runner_lost', stage: 'build' }, 'spec'],
    ['running', null, 'spec'],
    ['spec_review', null, 'approvals'],
    ['backlog', null, 'spec'],
    ['ready', null, 'spec'],
    ['review', null, 'spec'],
  ])('opens a %s card on its %s tab', (state, block, tab) => {
    expect(initialTab({ state, block })).toBe(tab)
  })
})

// What the card says when its state changes, whoever changed it (slice 3 spec, §11).
describe('stateAnnouncement', () => {
  it.each<[string, Parameters<typeof stateAnnouncement>[0], string]>([
    [
      'a move of a delivery run',
      { key: 'PAY-1', from: 'ready', to: 'running', latestVersion: null, draftFailure: null },
      'PAY-1 is now in Running.',
    ],
    [
      'a question arriving',
      {
        key: 'PAY-1',
        from: 'running',
        to: 'needs_approval',
        latestVersion: null,
        draftFailure: null,
      },
      'PAY-1 is now in Needs approval. PAY-1 has a question waiting in Approvals.',
    ],
    [
      'a draft finishing',
      { key: 'PAY-1', from: 'spec_draft', to: 'spec_review', latestVersion: 2, draftFailure: null },
      'PAY-1 is now in Spec review. v2 is ready to review in Approvals.',
    ],
    [
      'a redraft finishing',
      { key: 'PAY-1', from: 'spec_draft', to: 'spec_review', latestVersion: 3, draftFailure: null },
      'PAY-1 is now in Spec review. v3 is ready to review in Approvals.',
    ],
    [
      'a first draft failing',
      {
        key: 'PAY-1',
        from: 'spec_draft',
        to: 'backlog',
        latestVersion: null,
        draftFailure: 'the spec-writer saved no spec',
      },
      'PAY-1 is now in Backlog. The last draft did not finish: the spec-writer saved no spec.',
    ],
    [
      'a redraft failing',
      {
        key: 'PAY-1',
        from: 'spec_draft',
        to: 'spec_review',
        latestVersion: 1,
        draftFailure: 'the spec phase failed',
      },
      'PAY-1 is now in Spec review. The last draft did not finish: the spec phase failed.',
    ],
    [
      'a draft the owner cancelled',
      { key: 'PAY-1', from: 'spec_draft', to: 'backlog', latestVersion: null, draftFailure: null },
      'PAY-1 is now in Backlog.',
    ],
  ])('%s', (_name, change, text) => {
    expect(stateAnnouncement(change)).toBe(text)
  })
})

interface DecisionRow {
  name: string
  state: TaskState
  block_cause: Block['cause'] | null
  block_stage?: string | null
  plan_to_keep: boolean
  checkpoint: boolean
  approval_current: boolean
  offered: string[]
  stopped_run_actions: string[]
  open_proposals?: number
  has_pull_request: boolean
}
const decisionRows = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/decisions.json', import.meta.url), 'utf8'),
) as DecisionRow[]

const blockOf = (row: DecisionRow): Block | null =>
  row.block_cause === null
    ? null
    : { cause: row.block_cause, stage: (row.block_stage ?? null) as Block['stage'] }

describe('the shared decision table', () => {
  it.each(decisionRows)('$name: decisionsFor', (row) => {
    expect(
      decisionsFor(row.state, blockOf(row), row.open_proposals ?? 0, row.has_pull_request),
    ).toEqual(row.offered.filter((decision) => decision !== 'question'))
  })
  it.each(decisionRows.filter((row) => ['blocked', 'failed'].includes(row.state)))(
    '$name: actionsFor',
    (row) => {
      const actions = actionsFor(
        row.state,
        blockOf(row),
        row.plan_to_keep ? ({} as NonNullable<TaskView['plan_to_keep']>) : null,
      )
      const found = [
        actions.resume ? 'resume' : null,
        allowFilesOffered(row.state, blockOf(row)) ? 'allow_files' : null,
        actions.cancel ? 'cancel' : null,
        actions.rerun ? 'rerun_again' : null,
        actions.markDone && row.state === 'failed' ? 'mark_done' : null,
        actions.rerunKeep ? 'rerun_keep' : null,
        actions.redraft ? 'redraft' : null,
      ].filter((action) => action !== null)
      expect(found).toEqual(row.stopped_run_actions)
    },
  )
})

describe('initialTab for a proposal', () => {
  const approval = (kind: 'proposal' | 'question', status: 'open' | 'expired') => ({
    id: 'a',
    kind,
    status,
    questions: 1,
  })
  it.each([
    {
      name: 'an open proposal',
      state: 'needs_approval',
      block: null,
      kind: 'proposal',
      status: 'open',
      tab: 'proposals',
    },
    {
      name: 'an expired proposal',
      state: 'blocked',
      block: { cause: 'approval_expired', stage: null },
      kind: 'proposal',
      status: 'expired',
      tab: 'proposals',
    },
    {
      name: 'an open question',
      state: 'needs_approval',
      block: null,
      kind: 'question',
      status: 'open',
      tab: 'approvals',
    },
  ] as const)('$name opens on $tab', ({ state, block, kind, status, tab }) => {
    expect(initialTab({ state, block, approval: approval(kind, status) })).toBe(tab)
  })
})

// A refused block (AIDP-14, R6): rows follow the fields quoted in AIDP-14's description.
describe('blockText for a refused block', () => {
  const MINSK = { timeZone: 'Europe/Minsk', locale: 'en-US' }
  const refused = (fields: Partial<Block>): Block => ({
    cause: 'refused',
    stage: 'build',
    refusal: 'usage_limit',
    message: 'Claude said this',
    api_status: null,
    window: null,
    resets_at: null,
    ...fields,
  })
  const LIMIT = {
    api_status: 429,
    window: 'five_hour' as const,
    resets_at: '2026-10-31T01:30:00.000Z',
  }
  const ROWS: { name: string; block: Block; has: string[]; hasNot?: string[] }[] = [
    {
      name: 'a five-hour limit the board resumes',
      block: refused({ ...LIMIT, resumes_at: '2026-10-31T01:31:00.000Z' }),
      has: ['five-hour', '4:30', 'during Build', 'The board resumes it then.'],
    },
    {
      name: 'a five-hour limit left to the owner',
      block: refused(LIMIT),
      has: ['five-hour', '4:30', 'Resume works once the limit has reset.'],
      hasNot: ['The board resumes it then.'],
    },
    {
      name: 'a seven-day limit',
      block: refused({ ...LIMIT, window: 'seven_day', resets_at: '2026-11-05T17:00:00.000Z' }),
      has: ['seven-day', '8:00'],
    },
    {
      name: 'a limit with no window or reset',
      block: refused({ api_status: 429 }),
      has: ['limit was reached', 'Resume works once the limit has reset.'],
      hasNot: ['five-hour', 'seven-day', 'subscription', 'board resumes'],
    },
    {
      name: 'a failed sign-in',
      block: refused({ refusal: 'sign_in', stage: 'plan' }),
      has: ['sign-in failed', 'during Plan', 'Sign in again, then Resume.'],
    },
    {
      name: 'a refused Claude account',
      block: { ...refused({ refusal: 'sign_in' }), account: 'Work' },
      has: [
        'The Claude account "Work" was refused during Build.',
        'Settings',
        'Resume',
        'expired or been revoked',
      ],
      hasNot: ["Claude Code's sign-in failed"],
    },
    {
      name: 'a billing refusal',
      block: refused({ refusal: 'billing' }),
      has: ['API key', 'credit or spend limit', 'then Resume.'],
    },
    {
      name: 'an API error with a status',
      block: refused({ refusal: 'api_error', api_status: 529 }),
      has: ['529', 'and its retries failed.'],
      hasNot: ['three'],
    },
    {
      name: 'an API error with no status',
      block: refused({ refusal: 'api_error' }),
      has: ['and its retries failed.'],
      hasNot: ['null', 'three'],
    },
    {
      name: 'a process with no result, at the tests',
      block: refused({ refusal: 'no_result', stage: 'tests' }),
      has: ['ended without a result', 'during the tests', 'and its retries failed.'],
      hasNot: ['three'],
    },
  ]
  it.each(ROWS)('AC9: $name', ({ block, has, hasNot = [] }) => {
    const text = blockText(block, MINSK)
    for (const part of has) expect(text).toContain(part)
    for (const part of hasNot) expect(text).not.toContain(part)
    expect(text.endsWith('Claude said this')).toBe(true)
  })

  const NO_RESULT = refused({ refusal: 'no_result', stage: 'plan' })
  const NO_RESULT_SENTENCE =
    'The Claude Code process ended without a result during Plan, and its retries failed.'

  it.each<[string, Block, string]>([
    [
      'an API error with a status',
      refused({ refusal: 'api_error', api_status: 529 }),
      'The Claude API returned an error (status 529) during Build, and its retries failed.',
    ],
    [
      'an API error with no status',
      refused({ refusal: 'api_error' }),
      'The Claude API returned an error during Build, and its retries failed.',
    ],
    ['a process with no result', NO_RESULT, NO_RESULT_SENTENCE],
  ])('words %s exactly, with no retry count', (_name, block, sentence) => {
    expect(blockText(block)).toBe(`${sentence} Claude Code said: Claude said this`)
  })

  it('announces a card blocked by a process with no result with that sentence', () => {
    expect(
      stateAnnouncement({
        key: 'PAY-1',
        from: 'running',
        to: 'blocked',
        latestVersion: null,
        draftFailure: null,
        block: NO_RESULT,
      }),
    ).toBe(`PAY-1 is now in Blocked. ${NO_RESULT_SENTENCE} Claude Code said: Claude said this`)
  })

  it('keeps a long message whole, apart from the sentence', () => {
    const message = 'x'.repeat(8000)
    expect(blockParts({ ...NO_RESULT, message })).toEqual({
      paragraph: NO_RESULT_SENTENCE,
      message: `Claude Code said: ${message}`,
    })
  })

  it('AC14: a machine sign-in keeps its text exactly', () => {
    expect(blockText(refused({ refusal: 'sign_in' }))).toBe(
      "Claude Code's sign-in failed during Build. Sign in again, then Resume. Claude Code said: Claude said this",
    )
  })

  it('AC15: a Claude sign-in step failure reads as its output; another command keeps its text', () => {
    const failed = (command: string): Block => ({
      cause: 'step_failed',
      stage: 'build',
      command,
      output: 'Claude sign-in is not chosen for PAY. Choose how.',
    })
    expect(blockText(failed('Claude sign-in'))).toBe(
      'Claude sign-in is not chosen for PAY. Choose how.',
    )
    expect(blockText(failed('make test'))).toBe('This step failed: make test')
  })

  it('AC9: offers Resume and Cancel run', () => {
    expect(actionsFor('blocked', refused({}))).toMatchObject({ resume: true, cancel: true })
  })

  it('AC10: announces a refused move to Blocked with the block’s text', () => {
    const block = refused({ ...LIMIT })
    expect(
      stateAnnouncement({
        key: 'PAY-1',
        from: 'running',
        to: 'blocked',
        latestVersion: null,
        draftFailure: null,
        block,
      }),
    ).toBe(`PAY-1 is now in Blocked. ${blockText(block)}`)
  })

  it('AC10: announces a refused spec draft the same way', () => {
    const block = refused({ refusal: 'sign_in', stage: 'spec' })
    expect(
      stateAnnouncement({
        key: 'PAY-1',
        from: 'spec_draft',
        to: 'blocked',
        latestVersion: null,
        draftFailure: null,
        block,
      }),
    ).toBe(`PAY-1 is now in Blocked. ${blockText(block)}`)
  })

  it('announces a move to Blocked for another cause as before', () => {
    expect(
      stateAnnouncement({
        key: 'PAY-1',
        from: 'running',
        to: 'blocked',
        latestVersion: null,
        draftFailure: null,
        block: { cause: 'runner_lost', stage: 'build' },
      }),
    ).toBe('PAY-1 is now in Blocked.')
  })
})

const STEP: Block = { cause: 'step_failed', stage: 'tests', command: 'npm ci', output: 'o' }
const timedOut = (timeout_seconds?: number): Block => ({
  ...STEP,
  exit_code: null,
  timed_out: true,
  ...(timeout_seconds === undefined ? {} : { timeout_seconds }),
})

describe('blockText for a setup or test command', () => {
  it.each<{ name: string; block: Block; text: string }>([
    {
      name: 'a 30 min limit',
      block: timedOut(1800),
      text: 'This step timed out at its 30 min limit: npm ci',
    },
    {
      name: 'a limit of minutes and seconds',
      block: timedOut(90),
      text: 'This step timed out at its 1 min 30 s limit: npm ci',
    },
    {
      name: 'a 1 s limit',
      block: timedOut(1),
      text: 'This step timed out at its 1 s limit: npm ci',
    },
    {
      name: 'a day’s limit',
      block: timedOut(86_400),
      text: 'This step timed out at its 24 h limit: npm ci',
    },
    { name: 'a timeout with no limit', block: timedOut(), text: 'This step failed: npm ci' },
    {
      name: 'an exit code',
      block: { ...STEP, exit_code: 1, timed_out: false },
      text: 'This step failed with exit code 1: npm ci',
    },
    {
      name: 'no exit code and no timeout',
      block: { ...STEP, exit_code: null, timed_out: false },
      text: 'This step failed: npm ci',
    },
    { name: 'neither field', block: STEP, text: 'This step failed: npm ci' },
    {
      name: 'the Claude sign-in block',
      block: { ...STEP, command: 'Claude sign-in', output: 'Choose how to sign in.' },
      text: 'Choose how to sign in.',
    },
  ])('AC13: $name', ({ block, text }) => {
    expect(blockText(block)).toBe(text)
  })
})

describe('the announcement of a command’s block', () => {
  const SLEPT = 'The machine slept for 15 min 54 s while the command ran.'
  const slept = (block: Block): Block => ({ ...block, slept_ms: 954_000 })
  const failed: Block = { ...STEP, exit_code: 1, timed_out: false, timeout_seconds: 1800 }
  const cannotRun: Block = {
    cause: 'cannot_run',
    stage: 'tests',
    missing: 'prerequisite',
    command: 'npm test',
    message: 'Docker is not installed.',
  }
  const refused: Block = {
    cause: 'refused',
    stage: 'tests',
    refusal: 'usage_limit',
    message: 'You hit your limit',
    window: null,
    resets_at: null,
  }
  const moved = 'PAY-1 is now in Blocked.'
  it.each<{ name: string; block: Block; text: string }>([
    {
      name: 'a timeout',
      block: timedOut(1800),
      text: `${moved} This step timed out at its 30 min limit: npm ci`,
    },
    {
      name: 'a timeout after a sleep',
      block: slept(timedOut(1800)),
      text: `${moved} This step timed out at its 30 min limit: npm ci. ${SLEPT}`,
    },
    { name: 'a failed step with nothing slept', block: failed, text: moved },
    {
      name: 'a failed step after a sleep',
      block: slept(failed),
      text: `${moved} This step failed with exit code 1: npm ci. ${SLEPT}`,
    },
    {
      name: 'a command that cannot run, after a sleep',
      block: slept(cannotRun),
      text: `${moved} The test command \`npm test\` could not run during the tests: Docker is not installed. Fix this machine, then Resume. ${SLEPT}`,
    },
    {
      name: 'a refusal after a sleep',
      block: slept(refused),
      text: `${moved} Claude Code refused the run during the tests: a limit was reached. Resume works once the limit has reset. Claude Code said: You hit your limit. ${SLEPT}`,
    },
  ])('AC15: $name', ({ block, text }) => {
    const change = { key: 'PAY-1', from: 'running', to: 'blocked' } as const
    expect(stateAnnouncement({ ...change, latestVersion: null, draftFailure: null, block })).toBe(
      text,
    )
  })
})

describe('a block for a test command that cannot run', () => {
  interface Row {
    name: string
    missing: 'prerequisite' | 'command'
    text: string
  }
  const ROWS: Row[] = [
    {
      name: 'a missing prerequisite',
      missing: 'prerequisite',
      text: 'The test command `npm test` could not run during the tests: Docker is not installed. Fix this machine, then Resume.',
    },
    {
      name: 'a missing command',
      missing: 'command',
      text: 'The test command `npm test` does not exist in this repository: Docker is not installed. Change the test command, then Resume.',
    },
  ]
  const blockFor = (missing: Row['missing'], stage: Block['stage'] = 'tests'): Block => ({
    cause: 'cannot_run',
    stage,
    missing,
    command: 'npm test',
    message: 'Docker is not installed.',
    output: 'o',
  })

  it.each(ROWS)('blockText for $name', ({ missing, text }) => {
    expect(blockText(blockFor(missing))).toBe(text)
  })
  it('names the setup command when its output says that is what could not run', () => {
    const block: Block = {
      ...blockFor('prerequisite'),
      command: 'npm ci',
      output: 'the setup command could not run: this machine lacks something it needs\no',
    }
    expect(blockText(block)).toBe(
      'The setup command `npm ci` could not run during the tests: Docker is not installed. Fix this machine, then Resume.',
    )
  })
  it('offers no Allow files, only Resume and Cancel', () => {
    const block = blockFor('prerequisite')
    expect(allowFilesOffered('blocked', block)).toBe(false)
    expect(actionsFor('blocked', block)).toMatchObject({ resume: true, cancel: true })
  })
  it.each(ROWS)('announces a move to Blocked for $name with the block’s text', ({ missing }) => {
    const block = blockFor(missing)
    expect(
      stateAnnouncement({
        key: 'PAY-1',
        from: 'running',
        to: 'blocked',
        latestVersion: null,
        draftFailure: null,
        block,
      }),
    ).toBe(`PAY-1 is now in Blocked. ${blockText(block)}`)
  })
})
