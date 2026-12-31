import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { BlockCause, TaskState } from '../../src/shared/vocabulary.js'
import {
  DECISIONS,
  DECISION_MODES,
  offered,
  offeredDecisions,
  recommendableActions,
  stands,
  stoppedRunActions,
  type Decision,
  type DecisionFacts,
  type StoppedRunAction,
  type SubjectFacts,
} from '../../src/modules/approvals/decision-rules.js'

interface Row {
  name: string
  state: TaskState
  block_cause: BlockCause | null
  block_stage?: string
  plan_to_keep: boolean
  checkpoint: boolean
  approval_current: boolean
  open_proposals?: number
  has_pull_request: boolean
  offered: Decision[]
  stopped_run_actions: StoppedRunAction[]
  recommendable_actions: StoppedRunAction[]
}
const rows = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/decisions.json', import.meta.url), 'utf8'),
) as Row[]

const factsOf = (row: Row): DecisionFacts => ({
  taskState: row.state,
  blockCause: row.block_cause,
  blockStage: row.block_stage ?? null,
  planToKeep: row.plan_to_keep,
  checkpoint: row.checkpoint,
  approvalCurrent: row.approval_current,
  openProposals: Array.from({ length: row.open_proposals ?? 0 }, (_, i) => `p${i}`),
  hasPullRequest: row.has_pull_request,
})

describe('the decision rules, on the shared table', () => {
  it.each(rows)('$name: offered', (row) => {
    expect(offeredDecisions(factsOf(row))).toEqual(row.offered)
  })
  it.each(rows)('$name: stopped-run actions', (row) => {
    expect(stoppedRunActions(factsOf(row))).toEqual(row.stopped_run_actions)
  })
  it.each(rows)('$name: recommendable actions', (row) => {
    expect(recommendableActions(factsOf(row))).toEqual(row.recommendable_actions)
  })
  it.each(['prepare', 'tests'])(
    'a cannot_run block at %s offers Resume and Cancel, never Allow files',
    (blockStage) => {
      const facts: DecisionFacts = {
        taskState: 'blocked',
        blockCause: 'cannot_run',
        blockStage,
        planToKeep: false,
        checkpoint: true,
        approvalCurrent: false,
        openProposals: [],
        hasPullRequest: false,
      }
      expect(stoppedRunActions(facts)).toEqual(['resume', 'cancel'])
    },
  )
  it('lists the seven decisions', () => {
    expect(DECISIONS).toEqual([
      'question',
      'spec_review',
      'stopped_run',
      'mark_done',
      'proposal',
      'pull_request',
      'mockup',
    ])
  })
})

const base: SubjectFacts = {
  taskState: 'spec_review',
  blockCause: null,
  blockStage: null,
  planToKeep: false,
  checkpoint: false,
  approvalCurrent: false,
  openProposals: [],
  hasPullRequest: false,
  latestSpecVersion: 3,
  approvedSpecVersion: null,
  latestRunId: null,
  latestDeliveryRunId: null,
  runBlock: null,
}

describe('stands', () => {
  const cases: {
    name: string
    decision: 'spec_review' | 'stopped_run' | 'mark_done' | 'pull_request'
    subject: Parameters<typeof stands>[1]
    facts: SubjectFacts
    expected: boolean
  }[] = [
    {
      name: 'the same version',
      decision: 'spec_review',
      subject: { spec_version: 3 },
      facts: base,
      expected: true,
    },
    {
      name: 'a newer version',
      decision: 'spec_review',
      subject: { spec_version: 3 },
      facts: { ...base, latestSpecVersion: 4 },
      expected: false,
    },
    {
      name: 'the card left Spec review',
      decision: 'spec_review',
      subject: { spec_version: 3 },
      facts: { ...base, taskState: 'ready' },
      expected: false,
    },
    {
      name: 'a stopped run that is still blocked the same way',
      decision: 'stopped_run',
      subject: { run_id: 'r1', task_state: 'blocked', block: 'step_failed' },
      facts: {
        ...base,
        taskState: 'blocked',
        blockCause: 'step_failed',
        latestRunId: 'r1',
        runBlock: 'step_failed',
      },
      expected: true,
    },
    {
      name: 'a stopped run that was resumed and blocked again with another cause',
      decision: 'stopped_run',
      subject: { run_id: 'r1', task_state: 'blocked', block: 'step_failed' },
      facts: {
        ...base,
        taskState: 'blocked',
        blockCause: 'runner_lost',
        latestRunId: 'r1',
        runBlock: 'runner_lost',
      },
      expected: false,
    },
    {
      name: 'a Failed card whose redraft ran since: the delivery run is still the subject',
      decision: 'stopped_run',
      subject: { run_id: 'd1', task_state: 'failed', block: null },
      facts: {
        ...base,
        taskState: 'failed',
        latestRunId: 's2',
        latestDeliveryRunId: 'd1',
        approvedSpecVersion: 1,
      },
      expected: true,
    },
    {
      name: 'a Failed card after a new delivery run failed',
      decision: 'stopped_run',
      subject: { run_id: 'd1', task_state: 'failed', block: null },
      facts: {
        ...base,
        taskState: 'failed',
        latestRunId: 'd2',
        latestDeliveryRunId: 'd2',
        approvedSpecVersion: 1,
      },
      expected: false,
    },
    {
      name: 'Mark done after a new delivery run',
      decision: 'mark_done',
      subject: { task_state: 'review', spec_version: 2, delivery_run_id: 'a' },
      facts: { ...base, taskState: 'review', approvedSpecVersion: 2, latestDeliveryRunId: 'b' },
      expected: false,
    },
    {
      name: 'Mark done on a Ready card whose queued run continues a pull request',
      decision: 'mark_done',
      subject: { task_state: 'ready', spec_version: 1, delivery_run_id: 'a' },
      facts: {
        ...base,
        taskState: 'ready',
        continuingPr: true,
        approvedSpecVersion: 1,
        latestDeliveryRunId: 'a',
      },
      expected: false,
    },
    {
      name: 'a review of the same latest delivery run',
      decision: 'pull_request',
      subject: { pr_run_id: 'a' },
      facts: { ...base, taskState: 'review', hasPullRequest: true, latestDeliveryRunId: 'a' },
      expected: true,
    },
    {
      name: 'a review after another delivery run',
      decision: 'pull_request',
      subject: { pr_run_id: 'a' },
      facts: { ...base, taskState: 'review', hasPullRequest: true, latestDeliveryRunId: 'b' },
      expected: false,
    },
    {
      name: 'a review once the card is Done',
      decision: 'pull_request',
      subject: { pr_run_id: 'a' },
      facts: { ...base, taskState: 'done', hasPullRequest: true, latestDeliveryRunId: 'a' },
      expected: false,
    },
    {
      name: 'a review once the card is Failed',
      decision: 'pull_request',
      subject: { pr_run_id: 'a' },
      facts: { ...base, taskState: 'failed', hasPullRequest: true, latestDeliveryRunId: 'a' },
      expected: false,
    },
    {
      name: 'Mark done unchanged',
      decision: 'mark_done',
      subject: { task_state: 'review', spec_version: 2, delivery_run_id: 'a' },
      facts: { ...base, taskState: 'review', approvedSpecVersion: 2, latestDeliveryRunId: 'a' },
      expected: true,
    },
  ]
  it.each(cases)('$name', ({ decision, subject, facts, expected }) => {
    expect(stands(decision, subject, facts)).toBe(expected)
  })
})

describe('stands for a proposal', () => {
  const open = { ...base, taskState: 'running' as const, openProposals: ['p1', 'p2'] }
  it.each([
    { name: 'while it is open', id: 'p1', facts: open, expected: true },
    { name: 'once it is settled', id: 'p3', facts: open, expected: false },
    {
      name: 'with no proposal open',
      id: 'p1',
      facts: { ...open, openProposals: [] },
      expected: false,
    },
  ])('$name', ({ id, facts, expected }) => {
    expect(stands('proposal', { proposal_id: id }, facts)).toBe(expected)
  })
})

describe('offered mark_done on a Ready card', () => {
  it.each([
    [false, true],
    [true, false],
  ])('with a continuing pull request %s is %s', (continuingPr, expected) => {
    expect(offered('mark_done', { ...base, taskState: 'ready', continuingPr })).toBe(expected)
  })
})

describe('DECISION_MODES.question', () => {
  it('offers suggest, explain, the whole-batch suggestion and review plan', () => {
    expect([...DECISION_MODES.question]).toEqual([
      'suggest',
      'explain',
      'suggest_all',
      'review_plan',
    ])
  })
})

describe('the decision mockup (AC26)', () => {
  const facts = (overrides: Partial<SubjectFacts>): SubjectFacts => ({ ...base, ...overrides })
  it.each([
    {
      name: 'an open mockup with a succeeded round',
      over: { offeredMockups: ['m1'] },
      expected: true,
    },
    {
      name: 'a dismissed mockup, or one whose only round is in flight',
      over: { offeredMockups: [] },
      expected: false,
    },
    {
      name: 'a project whose newest kits run succeeded with suggestions',
      over: { kitsRun: 'k1' },
      expected: true,
    },
    { name: 'a project with neither', over: { kitsRun: null }, expected: false },
  ])('is offered for $name: $expected', ({ over, expected }) => {
    expect(offered('mockup', facts(over))).toBe(expected)
  })

  it('offers advise and nothing else', () => {
    expect([...DECISION_MODES.mockup]).toEqual(['advise'])
  })

  it.each([
    {
      name: 'a mockup that is offered',
      subject: { mockup_id: 'm1' },
      over: { offeredMockups: ['m1'] },
      expected: true,
    },
    {
      name: 'a mockup that is no longer offered',
      subject: { mockup_id: 'm1' },
      over: { offeredMockups: ['m2'] },
      expected: false,
    },
    {
      name: 'the newest kits run',
      subject: { kits_run: 'k1' },
      over: { kitsRun: 'k1' },
      expected: true,
    },
    {
      name: 'an older kits run',
      subject: { kits_run: 'k1' },
      over: { kitsRun: 'k2' },
      expected: false,
    },
  ])('stands for $name', ({ subject, over, expected }) => {
    expect(stands('mockup', subject, facts(over))).toBe(expected)
  })
})
