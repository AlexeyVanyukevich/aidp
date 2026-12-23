import { describe, expect, it } from 'vitest'
import {
  reportFigures,
  type FigureRequest,
  type FigureRun,
  type FigureSpec,
  type FigureTask,
  type PullStanding,
  type Range,
} from '../../src/modules/reports/report.figures.js'

const HOUR = 3_600_000
/** Hour `n` of the histories below; negative hours are before it. */
const h = (n: number) => new Date(Date.parse('2026-03-01T00:00:00Z') + n * HOUR)
const ALL: Range = { from: null, to: null }

let ids = 0
const delivery = (over: Partial<FigureRun> = {}): FigureRun => ({
  id: `run-${++ids}`,
  kind: 'delivery',
  number: 1,
  note: null,
  prNumber: null,
  continuesRun: null,
  status: 'succeeded',
  failureReason: null,
  createdAt: h(0),
  endedAt: h(0),
  failure: null,
  ...over,
})
const draft = (over: Partial<FigureRun> = {}): FigureRun => delivery({ kind: 'spec', ...over })
const version = (at: number, approved: number | null, byHand = false): FigureSpec => ({
  version: 1,
  createdAt: h(at),
  approvedAt: approved === null ? null : h(approved),
  byHand,
})
const request = (over: Partial<FigureRequest> = {}): FigureRequest => ({
  kind: 'question',
  status: 'answered',
  optionId: null,
  questions: 0,
  createdAt: h(0),
  answeredAt: h(0),
  ...over,
})
const task = (over: Partial<FigureTask> = {}): FigureTask => ({
  id: `task-${++ids}`,
  state: 'done',
  runs: [],
  specs: [],
  requests: [],
  ...over,
})
const merged = (at: number): PullStanding => ({ state: 'merged', at: h(at) })
const closed = (at: number): PullStanding => ({ state: 'closed', at: h(at) })
const pulls = (entries: [number, PullStanding][]) => new Map(entries)

/** A merged task of one delivery run, its pull request `pr`. */
const delivered = (pr: number, over: Partial<FigureTask> = {}): FigureTask =>
  task({ runs: [delivery({ prNumber: pr })], ...over })

const figuresOf = (tasks: FigureTask[], standing: [number, PullStanding][], range = ALL) =>
  reportFigures(tasks, pulls(standing), range).figures

describe('the pull request merge rate', () => {
  it('counts each merged or closed one once, and unknown ones apart (AC6)', () => {
    const tasks = [
      task({ runs: [delivery({ prNumber: 1 }), delivery({ prNumber: 1, createdAt: h(1) })] }),
      delivered(2),
      delivered(3),
      delivered(4),
      delivered(5),
    ]
    const figures = figuresOf(
      tasks,
      [
        [1, merged(1)],
        [2, closed(2)],
        [3, { state: 'open' }],
        [5, merged(100)],
      ],
      { from: h(0), to: h(10) },
    )
    expect(figures.pullRequestMergeRate).toEqual({ count: 1, of: 2, rate: 0.5, unknown: 1 })
  })
})

describe('the task delivery rate', () => {
  const RANGE: Range = { from: h(0), to: h(10) }
  interface Row {
    name: string
    task: FigureTask
    standing?: [number, PullStanding][]
    delivered: number
    ended: number
    unknown: number
  }
  const none = { delivered: 0, ended: 0, unknown: 0 }
  const rows: Row[] = [
    {
      name: 'merged',
      task: delivered(1),
      standing: [[1, merged(1)]],
      ...none,
      delivered: 1,
      ended: 1,
    },
    {
      name: 'failed with no pull request',
      task: task({ state: 'failed', runs: [delivery({ status: 'failed', endedAt: h(1) })] }),
      ...none,
      ended: 1,
    },
    {
      name: 'done by hand, its pull request closed',
      task: delivered(1),
      standing: [[1, closed(1)]],
      ...none,
      ended: 1,
    },
    {
      name: 'done, its pull request open',
      task: delivered(1),
      standing: [[1, { state: 'open' }]],
      ...none,
    },
    {
      name: 'running',
      task: task({ state: 'running', runs: [delivery({ status: 'running', endedAt: null })] }),
      ...none,
    },
    { name: 'done with no delivery run', task: task({ runs: [draft()] }), ...none },
    {
      name: 'failed, its pull request unreadable',
      task: task({ state: 'failed', runs: [delivery({ prNumber: 1, endedAt: h(1) })] }),
      ...none,
      unknown: 1,
    },
    {
      name: 'failed, one pull request open and one unreadable',
      task: task({
        state: 'failed',
        runs: [delivery({ prNumber: 1 }), delivery({ prNumber: 2, createdAt: h(1) })],
      }),
      standing: [[1, { state: 'open' }]],
      ...none,
    },
    {
      name: 'failed, first run ended before the range and last inside it',
      task: task({
        state: 'failed',
        runs: [
          delivery({ status: 'failed', createdAt: h(-9), endedAt: h(-8) }),
          delivery({ status: 'failed', createdAt: h(1), endedAt: h(2) }),
        ],
      }),
      ...none,
      ended: 1,
    },
    {
      name: 'failed, every date before the range',
      task: task({
        state: 'failed',
        runs: [delivery({ status: 'failed', createdAt: h(-9), endedAt: h(-8) })],
      }),
      ...none,
    },
    {
      name: 'failed, dated by its final failure row',
      task: task({
        state: 'failed',
        runs: [
          delivery({
            status: 'failed',
            createdAt: h(-9),
            endedAt: h(-8),
            failure: { cause: 'other', createdAt: h(2) },
          }),
        ],
      }),
      ...none,
      ended: 1,
    },
    {
      name: 'failed, dated by the close of its pull request',
      task: task({
        state: 'failed',
        runs: [delivery({ prNumber: 1, createdAt: h(-9), endedAt: h(-8) })],
      }),
      standing: [[1, closed(2)]],
      ...none,
      ended: 1,
    },
  ]

  it.each(rows)('counts a task $name (AC7)', (row) => {
    const rate = figuresOf([row.task], row.standing ?? [], RANGE).taskDeliveryRate
    expect({ delivered: rate.count, ended: rate.of, unknown: rate.unknown }).toEqual({
      delivered: row.delivered,
      ended: row.ended,
      unknown: row.unknown,
    })
  })
})

describe('send-backs', () => {
  it('gives the mean per merged task and the share with none (AC8)', () => {
    const failedFirst = task({
      runs: [
        delivery({ status: 'failed', createdAt: h(0) }),
        delivery({ number: 2, prNumber: 1, createdAt: h(1) }),
      ],
    })
    const once = task({
      runs: [
        delivery({ prNumber: 2 }),
        delivery({ number: 2, prNumber: 2, continuesRun: 1, createdAt: h(1) }),
      ],
    })
    const twice = task({
      runs: [
        delivery({ prNumber: 3 }),
        delivery({ number: 2, prNumber: 3, continuesRun: 1, createdAt: h(1), status: 'failed' }),
        delivery({ number: 3, prNumber: 3, continuesRun: 2, createdAt: h(2) }),
      ],
    })
    const reopened = task({
      runs: [delivery({ prNumber: 4 }), delivery({ number: 2, prNumber: 5, createdAt: h(3) })],
    })
    const figures = figuresOf(
      [failedFirst, once, twice, reopened],
      [
        [1, merged(9)],
        [2, merged(9)],
        [3, merged(9)],
        [4, closed(2)],
        [5, merged(9)],
      ],
    )
    expect(figures.perTask.sendBacks).toBe(1)
    expect(figures.withoutSendBack).toEqual({ count: 1, of: 4, rate: 0.25 })
  })
})

describe('redrafts, plan changes and questions', () => {
  it('counts each kind per merged task (AC9)', () => {
    const one = delivered(1, {
      runs: [
        draft(),
        draft({ number: 2, note: 'shorter' }),
        draft({ number: 3, note: 'again' }),
        delivery({ prNumber: 1 }),
      ],
      requests: [
        request({ kind: 'plan' }),
        request({ kind: 'plan', optionId: 'approve' }),
        request({ status: 'open', answeredAt: null }),
        request({ kind: 'questions', questions: 3 }),
        request({ kind: 'out_of_plan' }),
        request({ kind: 'migration' }),
        request({ kind: 'proposal' }),
      ],
    })
    const { perTask } = figuresOf([one], [[1, merged(9)]])
    expect(perTask).toEqual({ sendBacks: 0, redrafts: 2, planChanges: 1, questions: 4 })
  })
})

describe('time to merge', () => {
  it('is the median from the first approval, over tasks merged in the range (AC10)', () => {
    const tasks = [
      delivered(1, { specs: [version(0, 8)] }),
      delivered(2, { specs: [version(0, 0), version(1, 5)] }),
      delivered(3, { specs: [version(0, 0)] }),
      delivered(4, { specs: [version(0, 0)] }),
      delivered(5),
    ]
    const figures = figuresOf(
      tasks,
      [
        [1, merged(10)],
        [2, merged(10)],
        [3, merged(30)],
        [4, merged(500)],
        [5, merged(10)],
      ],
      { from: h(0), to: h(100) },
    )
    expect(figures.timeToMergeMs).toBe(10 * HOUR)
  })
})

describe('waiting on questions and gates', () => {
  it('counts answered requests, each to at most 48 hours (AC12)', () => {
    const one = delivered(1, {
      requests: [
        request({ answeredAt: h(1) }),
        request({ kind: 'out_of_plan', answeredAt: h(2) }),
        request({ answeredAt: h(60) }),
        request({ status: 'withdrawn', answeredAt: null }),
        request({ kind: 'out_of_plan', createdAt: h(5), answeredAt: h(5) }),
      ],
    })
    expect(figuresOf([one], [[1, merged(99)]]).waiting.requestsMs).toBe(51 * HOUR)
  })
})

describe('waiting at the spec gate', () => {
  it.each([
    {
      name: 'a draft, then a redraft',
      runs: [
        draft({ endedAt: h(0) }),
        draft({ number: 2, note: 'x', createdAt: h(2), endedAt: h(3) }),
      ],
      specs: [version(0, null), version(3, 4)],
      hours: 3,
    },
    {
      name: 'a version saved by hand',
      runs: [],
      specs: [version(0, 5, true)],
      hours: 5,
    },
    {
      name: 'a redraft that fails and saves nothing',
      runs: [
        draft({ endedAt: h(0) }),
        draft({ number: 2, note: 'x', status: 'failed', createdAt: h(1), endedAt: h(2) }),
      ],
      specs: [version(0, 4)],
      hours: 3,
    },
    {
      name: 'a first draft that fails, with no version yet',
      runs: [
        draft({ status: 'failed', endedAt: h(0) }),
        draft({ number: 2, createdAt: h(99), endedAt: h(100) }),
      ],
      specs: [version(100, 101)],
      hours: 1,
    },
  ])('sums the spans of $name (AC13)', ({ runs, specs, hours }) => {
    const one = delivered(1, {
      runs: [...runs, delivery({ prNumber: 1, createdAt: h(200) })],
      specs,
    })
    expect(figuresOf([one], [[1, merged(300)]]).waiting.specGateMs).toBe(hours * HOUR)
  })
})

describe('waiting on the pull request review', () => {
  it.each([
    {
      name: 'a send-back that fails, then a merge',
      runs: [
        delivery({ prNumber: 1, endedAt: h(0) }),
        delivery({
          number: 2,
          prNumber: 1,
          continuesRun: 1,
          status: 'failed' as const,
          createdAt: h(5),
          endedAt: h(6),
        }),
      ],
      at: 9,
      hours: 8,
    },
    {
      name: 'a failed run that continues nothing, which opens no span',
      runs: [
        delivery({ status: 'failed', endedAt: h(0) }),
        delivery({ number: 2, status: 'cancelled', createdAt: h(2), endedAt: h(3) }),
        delivery({ number: 3, prNumber: 1, createdAt: h(5), endedAt: h(6) }),
      ],
      at: 9,
      hours: 3,
    },
    {
      name: 'a merge before the run ended, which adds nothing',
      runs: [delivery({ prNumber: 1, endedAt: h(10) })],
      at: 9,
      hours: 0,
    },
  ])('sums the spans of $name (AC14)', ({ runs, at, hours }) => {
    expect(figuresOf([task({ runs })], [[1, merged(at)]]).waiting.reviewMs).toBe(hours * HOUR)
  })
})

describe('the waiting medians', () => {
  it('counts a line a task never waited on as zero (AC15)', () => {
    const waited = (pr: number, requests: number, gate: number | null, review: number) =>
      task({
        runs: [delivery({ prNumber: pr, createdAt: h(0), endedAt: h(100) })],
        specs: gate === null ? [] : [version(0, gate, true)],
        requests: [request({ answeredAt: h(requests) })],
        id: `waited-${pr}-${review}`,
      })
    const { waiting } = figuresOf(
      [waited(1, 1, null, 10), waited(2, 5, 2, 1), waited(3, 30, 7, 3)],
      [
        [1, merged(110)],
        [2, merged(101)],
        [3, merged(103)],
      ],
    )
    // Requests 1, 5, 30; gate 0, 2, 7; review 10, 1, 3; totals 11, 8, 40.
    expect(waiting).toEqual({
      requestsMs: 5 * HOUR,
      specGateMs: 2 * HOUR,
      reviewMs: 3 * HOUR,
      totalMs: 11 * HOUR,
    })
  })
})

describe('failed and cancelled runs', () => {
  it('counts each run once by cause, and cancelled ones apart (AC16)', () => {
    const tasks = [
      task({
        state: 'failed',
        runs: [
          delivery({ status: 'failed', failure: { cause: 'verify_failed', createdAt: h(1) } }),
          delivery({ status: 'failed' }),
          draft({ failureReason: 'it broke' }),
          delivery({
            prNumber: 1,
            failureReason: 'closed',
            failure: { cause: 'pr_closed', createdAt: h(2) },
          }),
        ],
      }),
      task({ runs: [delivery({ prNumber: 2 })] }),
      task({
        state: 'backlog',
        runs: [
          delivery({ status: 'cancelled', failure: { cause: 'cancelled', createdAt: h(1) } }),
          draft({ status: 'cancelled' }),
          delivery({}),
          delivery({ status: 'failed', endedAt: h(500) }),
        ],
      }),
    ]
    const figures = figuresOf(
      tasks,
      [
        [1, closed(2)],
        [2, closed(3)],
      ],
      { from: h(0), to: h(100) },
    )
    expect(figures.failures).toEqual([
      { cause: 'other', count: 2 },
      { cause: 'pr_closed', count: 2 },
      { cause: 'verify_failed', count: 1 },
    ])
    expect(figures.cancelled).toBe(2)
  })
})

describe('with nothing to divide by', () => {
  it('gives null, never zero (AC17)', () => {
    expect(figuresOf([], [])).toEqual({
      pullRequestMergeRate: { count: 0, of: 0, rate: null, unknown: 0 },
      taskDeliveryRate: { count: 0, of: 0, rate: null, unknown: 0 },
      withoutSendBack: { count: 0, of: 0, rate: null },
      perTask: { sendBacks: null, redrafts: null, planChanges: null, questions: null },
      timeToMergeMs: null,
      waiting: { requestsMs: null, specGateMs: null, reviewMs: null, totalMs: null },
      failures: [],
      cancelled: 0,
    })
  })
})
