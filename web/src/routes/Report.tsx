import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import { Link, useParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { Button, Field, Input, Notice } from '@zellige/react'
import { api } from '../api'
import { useAnnouncer } from '../announce'
import { formatPercent, formatSpan } from '../card/format'
import { FAILURE_LABELS } from '../failure-labels'
import { Loaded } from '../Loaded'
import { usePage } from '../page'
import { defaultDays, instants, rangeText, wrongOrder, type DayRange } from '../report-range'
import type { ProjectReport } from '../types'

const HALF_TYPED = 'Enter a whole date, or clear the field.'
const WRONG_ORDER = 'From must be on or before To.'

/** What is wrong with the field that has focus moved to it. */
interface Problem {
  field: keyof DayRange
  text: string
}

export function Report() {
  const { key = '' } = useParams()
  const heading = usePage(`${key} report`, `report:${key}`)
  const [shown, setShown] = useState<DayRange>(() => defaultDays(new Date()))
  const [first] = useState(shown)
  const [problem, setProblem] = useState<Problem>()
  const from = useRef<HTMLInputElement>(null)
  const to = useRef<HTMLInputElement>(null)
  const unannounced = useRef(false)
  const { message, announce } = useAnnouncer()
  const report = useQuery({
    queryKey: ['report', key, shown.from, shown.to],
    queryFn: () => api.report(key, instants(shown)),
    refetchOnWindowFocus: false,
  })

  // A changed range is said once, when its figures are on the page.
  const arrived = report.data !== undefined && !report.isFetching
  useEffect(() => {
    if (!arrived || !unannounced.current) return
    unannounced.current = false
    announce(rangeText(shown))
  })

  const refused = (
    field: keyof DayRange,
    text: string,
    input: RefObject<HTMLInputElement | null>,
  ) => {
    setProblem({ field, text })
    input.current?.focus()
  }
  // Applied on a deliberate act only: a year being typed passes through dates nobody meant.
  const apply = (event: FormEvent) => {
    event.preventDefault()
    // A half-typed date reads as empty, which would mean "no end".
    if (from.current?.validity.badInput) {
      refused('from', HALF_TYPED, from)
      return
    }
    if (to.current?.validity.badInput) {
      refused('to', HALF_TYPED, to)
      return
    }
    const days = { from: from.current?.value ?? '', to: to.current?.value ?? '' }
    if (wrongOrder(days)) {
      refused('from', WRONG_ORDER, from)
      return
    }
    setProblem(undefined)
    if (days.from === shown.from && days.to === shown.to) return
    unannounced.current = true
    setShown(days)
  }
  const errorOf = (field: keyof DayRange) => (problem?.field === field ? problem.text : undefined)

  return (
    <main className="page">
      <Link to={`/p/${key}`} aria-label={`Board of ${key}`}>
        Board
      </Link>
      <h1 ref={heading} tabIndex={-1}>{`${key} report`}</h1>
      <form className="register" noValidate onSubmit={apply}>
        <Field label="From" error={errorOf('from')}>
          <Input ref={from} type="date" defaultValue={first.from} />
        </Field>
        <Field label="To" error={errorOf('to')}>
          <Input ref={to} type="date" defaultValue={first.to} />
        </Field>
        <Button type="submit" variant="primary">
          Apply
        </Button>
      </form>
      <Notice className="announce">{message}</Notice>
      <Loaded query={report} failure="The report could not be loaded.">
        {(data) => <ReportView report={data} />}
      </Loaded>
    </main>
  )
}

const figure = (value: number | null) =>
  value === null ? '—' : String(Math.round(value * 100) / 100)

const cost = ({ usd, complete }: { usd: number | null; complete: boolean }) =>
  `${usd === null ? '—' : usd.toFixed(2)}${complete ? '' : ' (some models have no price)'}`

/** A named figure per row; `about`, when given, is what the figure was counted from. */
function Figures({ title, rows }: { title: string; rows: [string, string, ReactNode?][] }) {
  return (
    <>
      <h2>{title}</h2>
      <table>
        <tbody>
          {rows.map(([name, value, about]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              <td>{value}</td>
              {about === undefined ? null : <td>{about}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

export function ReportView({ report }: { report: ProjectReport }) {
  const { pullRequestMergeRate: merge, taskDeliveryRate: delivery, perTask, waiting } = report
  const clean = report.withoutSendBack
  return (
    <>
      <Figures
        title="Delivery"
        rows={[
          [
            'Pull request merge rate',
            formatPercent(merge.rate),
            `${merge.count} of ${merge.of} merged; ${merge.unknown} unknown`,
          ],
          [
            'Task delivery rate',
            formatPercent(delivery.rate),
            `${delivery.count} of ${delivery.of} delivered; ${delivery.unknown} unknown`,
          ],
          [
            'Merged without a send-back',
            formatPercent(clean.rate),
            `${clean.count} of ${clean.of} tasks`,
          ],
        ]}
      />
      <Figures
        title="Rework"
        rows={[
          ['Send-backs per task', figure(perTask.sendBacks)],
          ['Spec redrafts per task', figure(perTask.redrafts)],
          ['Plan change requests per task', figure(perTask.planChanges)],
          ['Questions per task', figure(perTask.questions)],
        ]}
      />
      <Figures
        title="Time (medians over merged tasks)"
        rows={[
          ['Time to merge (median)', formatSpan(report.timeToMergeMs)],
          ['Waiting on questions and gates', formatSpan(waiting.requestsMs)],
          ['Waiting at the spec gate', formatSpan(waiting.specGateMs)],
          ['Waiting on pull request review', formatSpan(waiting.reviewMs)],
          ['Waiting in total', formatSpan(waiting.totalMs)],
        ]}
      />
      <p>Time spent Blocked is not counted.</p>
      <Figures
        title="Cost"
        rows={[
          ['Cost per merged pull request (USD)', cost(report.costPerMergedPullRequest)],
          ['Total spend (USD)', cost(report.totalSpend)],
        ]}
      />
      <h2>Failed runs</h2>
      {report.failures.length === 0 ? (
        <p>No failed runs.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Cause</th>
              <th scope="col">Runs</th>
            </tr>
          </thead>
          <tbody>
            {report.failures.map(({ cause, count }) => (
              <tr key={cause}>
                <th scope="row">{FAILURE_LABELS[cause]}</th>
                <td>{count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>{`Cancelled runs: ${report.cancelled}`}</p>
    </>
  )
}
