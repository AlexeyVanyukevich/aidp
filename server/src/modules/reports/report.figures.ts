/**
 * The arithmetic of the delivery report: values in, figures out, nothing read from the database.
 * `docs/architecture.md` states each definition.
 */
import { APPROVAL_TTL_MS } from '../runs/sweep-rules.js'
import type {
  ApprovalKind,
  ApprovalStatus,
  FailureCause,
  RunStatus,
  TaskState,
} from '../../shared/vocabulary.js'

/** `from <= time < to`; an absent end is open. */
export interface Range {
  from: Date | null
  to: Date | null
}

export const inRange = (at: Date, { from, to }: Range): boolean =>
  (from === null || at >= from) && (to === null || at < to)

/** Where a pull request stands, as the board knows it. */
export type PullStanding =
  { state: 'merged' | 'closed'; at: Date } | { state: 'open' } | { state: 'unknown' }

/** A spec or delivery run. */
export interface FigureRun {
  id: string
  kind: 'spec' | 'delivery'
  number: number
  note: string | null
  prNumber: number | null
  continuesRun: number | null
  status: RunStatus
  failureReason: string | null
  createdAt: Date
  endedAt: Date | null
  /** The run's final failure row. */
  failure: { cause: FailureCause; createdAt: Date } | null
}

export interface FigureSpec {
  version: number
  createdAt: Date
  approvedAt: Date | null
  /** Saved by hand, so no spec run wrote it. */
  byHand: boolean
}

export interface FigureRequest {
  kind: ApprovalKind
  status: ApprovalStatus
  /** The option the answer chose. */
  optionId: string | null
  /** How many questions a batch holds. */
  questions: number
  createdAt: Date
  answeredAt: Date | null
}

export interface FigureTask {
  id: string
  state: TaskState
  runs: FigureRun[]
  specs: FigureSpec[]
  requests: FigureRequest[]
}

export interface Share {
  count: number
  of: number
  rate: number | null
}

export interface Figures {
  pullRequestMergeRate: Share & { unknown: number }
  taskDeliveryRate: Share & { unknown: number }
  withoutSendBack: Share
  perTask: {
    sendBacks: number | null
    redrafts: number | null
    planChanges: number | null
    questions: number | null
  }
  timeToMergeMs: number | null
  waiting: {
    requestsMs: number | null
    specGateMs: number | null
    reviewMs: number | null
    totalMs: number | null
  }
  failures: { cause: FailureCause; count: number }[]
  cancelled: number
}

export interface Report {
  figures: Figures
  /** The merged tasks of the range and their merged pull requests, which the cost is divided by. */
  merged: { taskIds: string[]; pullRequests: number }
}

type Pulls = ReadonlyMap<number, PullStanding>

const UNKNOWN: PullStanding = { state: 'unknown' }

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0)
const mean = (values: number[]): number | null =>
  values.length === 0 ? null : sum(values) / values.length
function median(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  const upper = sorted[Math.floor(sorted.length / 2)]
  const lower = sorted[Math.ceil(sorted.length / 2) - 1]
  return upper === undefined || lower === undefined ? null : (lower + upper) / 2
}
const share = (count: number, of: number): Share => ({
  count,
  of,
  rate: of === 0 ? null : count / of,
})
const latest = (dates: (Date | null | undefined)[]): Date | null =>
  dates.reduce<Date | null>(
    (last, date) => (date != null && (last === null || date > last) ? date : last),
    null,
  )
const earliest = (dates: (Date | null | undefined)[]): Date | null =>
  dates.reduce<Date | null>(
    (first, date) => (date != null && (first === null || date < first) ? date : first),
    null,
  )

const byCreation = (a: FigureRun, b: FigureRun) =>
  a.createdAt.getTime() - b.createdAt.getTime() || a.number - b.number
const deliveriesOf = (task: FigureTask) =>
  task.runs.filter((run) => run.kind === 'delivery').sort(byCreation)
const numbersOf = (runs: FigureRun[]) => [
  ...new Set(runs.flatMap((run) => (run.prNumber === null ? [] : [run.prNumber]))),
]
const standingOf = (pulls: Pulls, number: number) => pulls.get(number) ?? UNKNOWN
const overAt = (pulls: Pulls, number: number | null): Date | null => {
  if (number === null) return null
  const standing = standingOf(pulls, number)
  return standing.state === 'merged' || standing.state === 'closed' ? standing.at : null
}
const mergedAtOf = (pulls: Pulls, number: number): Date | null => {
  const standing = standingOf(pulls, number)
  return standing.state === 'merged' ? standing.at : null
}

/** Where an unknown pull request is dated: the latest end of a delivery run holding it. */
const unknownAt = (runs: FigureRun[]): Date | null =>
  latest(runs.map((run) => run.endedAt)) ?? latest(runs.map((run) => run.createdAt))

function mergeRate(tasks: FigureTask[], pulls: Pulls, range: Range) {
  const holders = new Map<number, FigureRun[]>()
  for (const run of tasks.flatMap(deliveriesOf)) {
    if (run.prNumber === null) continue
    holders.set(run.prNumber, [...(holders.get(run.prNumber) ?? []), run])
  }
  let merged = 0
  let finished = 0
  let unknown = 0
  for (const [number, runs] of holders) {
    const standing = standingOf(pulls, number)
    if (standing.state === 'merged' || standing.state === 'closed') {
      if (!inRange(standing.at, range)) continue
      finished++
      if (standing.state === 'merged') merged++
    } else if (standing.state === 'unknown') {
      const at = unknownAt(runs)
      if (at !== null && inRange(at, range)) unknown++
    }
  }
  return { ...share(merged, finished), unknown }
}

/** When the task's delivery ended, and whether it delivered; `unknown` when GitHub has not said. */
function outcomeOf(
  task: FigureTask,
  pulls: Pulls,
): { at: Date | null; outcome: 'delivered' | 'not' | 'unknown' } | null {
  const runs = deliveriesOf(task)
  if (runs.length === 0) return null
  const numbers = numbersOf(runs)
  const mergedAt = earliest(numbers.map((number) => mergedAtOf(pulls, number)))
  if (mergedAt !== null) return { at: mergedAt, outcome: 'delivered' }
  if (numbers.some((number) => standingOf(pulls, number).state === 'open')) return null
  if (task.state !== 'failed' && task.state !== 'done') return null
  const unread = numbers.filter((number) => standingOf(pulls, number).state === 'unknown')
  if (unread.length > 0) {
    const holding = runs.filter((run) => run.prNumber !== null && unread.includes(run.prNumber))
    return { at: unknownAt(holding), outcome: 'unknown' }
  }
  const at =
    latest([
      ...runs.map((run) => run.endedAt),
      ...runs.map((run) => run.failure?.createdAt),
      ...numbers.map((number) => overAt(pulls, number)),
    ]) ?? latest(runs.map((run) => run.createdAt))
  return { at, outcome: 'not' }
}

function deliveryRate(tasks: FigureTask[], pulls: Pulls, range: Range) {
  const ended = tasks.flatMap((task) => {
    const outcome = outcomeOf(task, pulls)
    return outcome !== null && outcome.at !== null && inRange(outcome.at, range)
      ? [outcome.outcome]
      : []
  })
  return {
    ...share(
      ended.filter((outcome) => outcome === 'delivered').length,
      ended.filter((outcome) => outcome !== 'unknown').length,
    ),
    unknown: ended.filter((outcome) => outcome === 'unknown').length,
  }
}

function sendBacks(task: FigureTask, pulls: Pulls): number {
  const runs = deliveriesOf(task)
  const continued = runs.filter((run) => run.continuesRun !== null).length
  const abandoned = numbersOf(runs).filter((number) => {
    if (standingOf(pulls, number).state !== 'closed') return false
    const last = runs.map((run) => run.prNumber).lastIndexOf(number)
    return runs.slice(last + 1).some((run) => run.continuesRun === null)
  }).length
  return continued + abandoned
}

const redrafts = (task: FigureTask): number =>
  task.runs.filter((run) => run.kind === 'spec' && run.note !== null).length

const planChanges = (task: FigureTask): number =>
  task.requests.filter(
    (request) =>
      request.kind === 'plan' && request.status === 'answered' && request.optionId !== 'approve',
  ).length

const questions = (task: FigureTask): number =>
  sum(
    task.requests.map((request) =>
      request.kind === 'question' ? 1 : request.kind === 'questions' ? request.questions : 0,
    ),
  )

const requestWait = (task: FigureTask): number =>
  sum(
    task.requests.map((request) =>
      request.status !== 'answered' || request.answeredAt === null
        ? 0
        : Math.min(request.answeredAt.getTime() - request.createdAt.getTime(), APPROVAL_TTL_MS),
    ),
  )

/** The spans from the card coming to Spec review to Approve spec or Redraft. */
function specGateWait(task: FigureTask): number {
  const unapprovedAt = (at: Date) => {
    const current = task.specs
      .filter((spec) => spec.createdAt <= at)
      .sort((a, b) => b.version - a.version)[0]
    return current !== undefined && (current.approvedAt === null || current.approvedAt > at)
  }
  const specRuns = task.runs.filter((run) => run.kind === 'spec')
  const events: { at: Date; opens: boolean }[] = [
    ...specRuns.flatMap((run) =>
      run.endedAt !== null && unapprovedAt(run.endedAt) ? [{ at: run.endedAt, opens: true }] : [],
    ),
    ...task.specs
      .filter((spec) => spec.byHand)
      .map((spec) => ({ at: spec.createdAt, opens: true })),
    ...task.specs.flatMap((spec) =>
      spec.approvedAt === null ? [] : [{ at: spec.approvedAt, opens: false }],
    ),
    ...specRuns
      .filter((run) => run.note !== null)
      .map((run) => ({ at: run.createdAt, opens: false })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || Number(b.opens) - Number(a.opens))

  let since: Date | null = null
  let total = 0
  for (const event of events) {
    if (event.opens) since ??= event.at
    else if (since !== null) {
      total += event.at.getTime() - since.getTime()
      since = null
    }
  }
  return total
}

/** The spans from a delivery run that leaves the card in Review to the owner's next move. */
function reviewWait(task: FigureTask, pulls: Pulls): number {
  const runs = deliveriesOf(task)
  return sum(
    runs.map((run, index) => {
      const leftInReview =
        run.status === 'succeeded' ||
        (run.continuesRun !== null && (run.status === 'failed' || run.status === 'cancelled'))
      const start = run.endedAt ?? run.failure?.createdAt
      if (!leftInReview || start === undefined) return 0
      const end = earliest([runs[index + 1]?.createdAt, overAt(pulls, run.prNumber)])
      return end === null ? 0 : Math.max(0, end.getTime() - start.getTime())
    }),
  )
}

/** Each failed or cancelled run once, with its cause and date. */
function failuresOf(tasks: FigureTask[], pulls: Pulls) {
  return tasks.flatMap((task) => {
    const runs = [...task.runs].sort(byCreation)
    const lastHolder = new Map<number, FigureRun>()
    for (const run of deliveriesOf(task))
      if (run.prNumber !== null) lastHolder.set(run.prNumber, run)
    return runs.flatMap((run): { cause: FailureCause; at: Date }[] => {
      if (run.failure !== null) return [{ cause: run.failure.cause, at: run.failure.createdAt }]
      const at = run.endedAt ?? run.createdAt
      if (run.status === 'cancelled') return [{ cause: 'cancelled', at }]
      if (run.status === 'failed') return [{ cause: 'other', at }]
      if (run.status !== 'succeeded') return []
      if (run.failureReason !== null) return [{ cause: 'other', at }]
      if (run.prNumber === null || lastHolder.get(run.prNumber)?.id !== run.id) return []
      const standing = standingOf(pulls, run.prNumber)
      return standing.state === 'closed' ? [{ cause: 'pr_closed', at: standing.at }] : []
    })
  })
}

export function reportFigures(tasks: FigureTask[], pulls: Pulls, range: Range): Report {
  const merged = tasks.flatMap((task) => {
    const numbers = numbersOf(deliveriesOf(task))
    const at = earliest(numbers.map((number) => mergedAtOf(pulls, number)))
    if (at === null || !inRange(at, range)) return []
    return [
      { task, at, pulls: numbers.filter((number) => mergedAtOf(pulls, number) !== null).length },
    ]
  })
  const each = <T>(of: (task: FigureTask) => T): T[] => merged.map(({ task }) => of(task))

  const backs = each((task) => sendBacks(task, pulls))
  const waits = each((task) => {
    const requests = requestWait(task)
    const specGate = specGateWait(task)
    const review = reviewWait(task, pulls)
    return { requests, specGate, review, total: requests + specGate + review }
  })
  const toMerge = merged.flatMap(({ task, at }) => {
    const approved = earliest(task.specs.map((spec) => spec.approvedAt))
    return approved === null ? [] : [at.getTime() - approved.getTime()]
  })

  const failed = failuresOf(tasks, pulls).filter((failure) => inRange(failure.at, range))
  const causes = new Map<FailureCause, number>()
  for (const { cause } of failed)
    if (cause !== 'cancelled') causes.set(cause, (causes.get(cause) ?? 0) + 1)

  return {
    figures: {
      pullRequestMergeRate: mergeRate(tasks, pulls, range),
      taskDeliveryRate: deliveryRate(tasks, pulls, range),
      withoutSendBack: share(backs.filter((count) => count === 0).length, merged.length),
      perTask: {
        sendBacks: mean(backs),
        redrafts: mean(each(redrafts)),
        planChanges: mean(each(planChanges)),
        questions: mean(each(questions)),
      },
      timeToMergeMs: median(toMerge),
      waiting: {
        requestsMs: median(waits.map((wait) => wait.requests)),
        specGateMs: median(waits.map((wait) => wait.specGate)),
        reviewMs: median(waits.map((wait) => wait.review)),
        totalMs: median(waits.map((wait) => wait.total)),
      },
      failures: [...causes]
        .map(([cause, count]) => ({ cause, count }))
        .sort((a, b) => a.cause.localeCompare(b.cause)),
      cancelled: failed.filter((failure) => failure.cause === 'cancelled').length,
    },
    merged: {
      taskIds: merged.map(({ task }) => task.id),
      pullRequests: sum(merged.map((entry) => entry.pulls)),
    },
  }
}
