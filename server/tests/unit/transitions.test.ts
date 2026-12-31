import { describe, expect, it } from 'vitest'
import { MOVES, nextState, type Facts, type Move } from '../../src/modules/tasks/transitions.js'
import { TASK_STATES, type TaskState } from '../../src/shared/vocabulary.js'

const DELIVERY: Facts = { run: 'delivery', hasSpec: true, latestApproved: true }
const FIRST_DRAFT: Facts = { run: 'spec', hasSpec: false, latestApproved: false }
const REDRAFT: Facts = { run: 'spec', hasSpec: true, latestApproved: false }
const FROM_FAILED: Facts = { run: 'spec', hasSpec: true, latestApproved: true }
const CONTINUING: Facts = { run: 'delivery', hasSpec: true, latestApproved: true, continuing: true }
const PR_CLOSED: Facts = {
  run: 'delivery',
  hasSpec: true,
  latestApproved: true,
  continuing: true,
  prClosed: true,
}

/**
 * The rows of the MVP spec's §5 table that slices 1 to 3 build — slice 2's from its own spec's
 * §4, slice 3's from its spec's §4 — written out independently of the implementation. A row
 * without facts holds for a delivery run on a task with a spec.
 */
const ALLOWED: [TaskState, Move, TaskState, Facts?][] = [
  ['backlog', 'save_spec', 'spec_review'],
  ['spec_review', 'save_spec', 'spec_review'],
  // AIDP-55: a Failed card goes back to its spec.
  ['failed', 'save_spec', 'spec_review'],
  ['failed', 'redraft', 'spec_draft', FROM_FAILED],
  ['spec_review', 'approve', 'ready'],
  ['ready', 'claim', 'running'],
  ['running', 'finish_review', 'review'],
  ['running', 'fail', 'failed'],
  ['ready', 'cancel', 'failed'],
  ['running', 'cancel', 'failed'],
  ['failed', 'rerun', 'ready'],
  ['review', 'merge', 'done'],
  ['review', 'drag_done', 'done'],
  ['review', 'close_pr', 'failed'],
  // AIDP-22: a fix made outside a run closes its task from Backlog, Spec review, Failed, and Ready with no PR to continue.
  ['backlog', 'mark_done', 'done'],
  ['spec_review', 'mark_done', 'done'],
  ['failed', 'mark_done', 'done'],
  ['ready', 'mark_done', 'done'],
  // Slice 2: pause, block, resume, and Cancel from the two new waiting states.
  ['running', 'request_approval', 'needs_approval'],
  ['needs_approval', 'answer', 'running'],
  ['blocked', 'answer', 'running'],
  ['needs_approval', 'expire', 'blocked'],
  ['running', 'block', 'blocked'],
  ['blocked', 'resume', 'running'],
  ['needs_approval', 'cancel', 'failed'],
  ['blocked', 'cancel', 'failed'],
  // Slice 3: drafting and redrafting a spec, a draft's pauses, and its end.
  ['backlog', 'draft_spec', 'spec_draft', FIRST_DRAFT],
  ['spec_review', 'redraft', 'spec_draft', REDRAFT],
  ['spec_draft', 'finish_draft', 'spec_review', REDRAFT],
  ['spec_draft', 'drop_draft', 'backlog', FIRST_DRAFT],
  ['spec_draft', 'drop_draft', 'spec_review', REDRAFT],
  ['needs_approval', 'drop_draft', 'backlog', FIRST_DRAFT],
  ['needs_approval', 'drop_draft', 'spec_review', REDRAFT],
  ['blocked', 'drop_draft', 'backlog', FIRST_DRAFT],
  ['blocked', 'drop_draft', 'spec_review', REDRAFT],
  ['spec_draft', 'drop_draft', 'failed', FROM_FAILED],
  ['needs_approval', 'drop_draft', 'failed', FROM_FAILED],
  ['blocked', 'drop_draft', 'failed', FROM_FAILED],
  ['spec_draft', 'request_approval', 'needs_approval', FIRST_DRAFT],
  ['spec_draft', 'block', 'blocked', FIRST_DRAFT],
  ['needs_approval', 'answer', 'spec_draft', FIRST_DRAFT],
  ['blocked', 'answer', 'spec_draft', REDRAFT],
  ['blocked', 'resume', 'spec_draft', FIRST_DRAFT],
  // AIDP-59: a send-back, and a continuing run's end goes back to Review.
  ['review', 'send_back', 'ready'],
  ['running', 'finish_review', 'review', CONTINUING],
  ['running', 'fail', 'review', CONTINUING],
  ['running', 'cancel', 'review', CONTINUING],
  ['ready', 'cancel', 'review', CONTINUING],
  ['needs_approval', 'cancel', 'review', CONTINUING],
  ['blocked', 'cancel', 'review', CONTINUING],
  ['running', 'fail', 'failed', PR_CLOSED],
]

describe('nextState', () => {
  it.each(ALLOWED)('%s --%s--> %s, %o', (from, move, to, facts) => {
    expect(nextState(from, move, facts ?? DELIVERY)).toBe(to)
  })

  const allowedKeys = new Set(ALLOWED.map(([from, move]) => `${from}/${move}`))
  const refused = TASK_STATES.flatMap((from) =>
    MOVES.filter((move) => !allowedKeys.has(`${from}/${move}`)).map(
      (move) => [from, move] as const,
    ),
  )

  // Whatever the facts: a refused pair is refused for a draft and a delivery run alike.
  it.each(refused)('refuses %s --%s-->', (from, move) => {
    for (const facts of [DELIVERY, FIRST_DRAFT, REDRAFT, CONTINUING])
      expect(nextState(from, move, facts)).toBeUndefined()
  })

  it('has no move the table above does not mention', () => {
    expect(new Set(MOVES)).toEqual(new Set(ALLOWED.map(([, move]) => move)))
  })
})
