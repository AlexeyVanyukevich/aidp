import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { defaultDays, instants, rangeText, wrongOrder } from '../../src/report-range'
import { ReportView } from '../../src/routes/Report'
import type { ProjectReport } from '../../src/types'

// The kit's published build cannot load in Node here.
vi.mock('@zellige/react', () => ({
  Button: () => null,
  Field: () => null,
  Input: () => null,
  Notice: () => null,
  Loading: () => null,
  Trouble: () => null,
}))

const HOUR = 3_600_000

const full: ProjectReport = {
  pullRequestMergeRate: { count: 3, of: 4, rate: 0.75, unknown: 2 },
  taskDeliveryRate: { count: 1, of: 3, rate: 1 / 3, unknown: 5 },
  withoutSendBack: { count: 1, of: 8, rate: 0.125 },
  perTask: { sendBacks: 1.5, redrafts: 2, planChanges: 0.25, questions: 4 },
  timeToMergeMs: 50 * HOUR,
  waiting: {
    requestsMs: 2 * HOUR,
    specGateMs: 30 * 60_000,
    reviewMs: 27 * HOUR,
    totalMs: 75 * HOUR,
  },
  costPerMergedPullRequest: { usd: 12.5, complete: false },
  totalSpend: { usd: 40, complete: false },
  failures: [
    { cause: 'pr_closed', count: 2 },
    { cause: 'verify_failed', count: 1 },
  ],
  cancelled: 7,
}

const empty: ProjectReport = {
  pullRequestMergeRate: { count: 0, of: 0, rate: null, unknown: 0 },
  taskDeliveryRate: { count: 0, of: 0, rate: null, unknown: 0 },
  withoutSendBack: { count: 0, of: 0, rate: null },
  perTask: { sendBacks: null, redrafts: null, planChanges: null, questions: null },
  timeToMergeMs: null,
  waiting: { requestsMs: null, specGateMs: null, reviewMs: null, totalMs: null },
  costPerMergedPullRequest: { usd: null, complete: true },
  totalSpend: { usd: 0, complete: true },
  failures: [],
  cancelled: 0,
}

/** Each table row as its cells' text, so a figure is checked under its own name. */
const rows = (report: ProjectReport): string[] =>
  [...renderToStaticMarkup(<ReportView report={report} />).matchAll(/<tr>(.*?)<\/tr>/g)].map(
    ([, cells]) => cells!.replace(/<\/t[hd]>(?=<t[hd])/g, ' | ').replace(/<[^>]+>/g, ''),
  )

describe('the report view', () => {
  it.each([
    'Pull request merge rate | 75.0% | 3 of 4 merged; 2 unknown',
    'Task delivery rate | 33.3% | 1 of 3 delivered; 5 unknown',
    'Merged without a send-back | 12.5% | 1 of 8 tasks',
    'Send-backs per task | 1.5',
    'Spec redrafts per task | 2',
    'Plan change requests per task | 0.25',
    'Questions per task | 4',
    'Time to merge (median) | 2 d 2 h',
    'Waiting on questions and gates | 2 h 0 min',
    'Waiting at the spec gate | 30 min 0 s',
    'Waiting on pull request review | 1 d 3 h',
    'Waiting in total | 3 d 3 h',
    'Cost per merged pull request (USD) | 12.50 (some models have no price)',
    'Total spend (USD) | 40.00 (some models have no price)',
    'Pull request closed | 2',
    'Verify failed | 1',
  ])('holds the row %s', (row) => {
    expect(rows(full)).toContain(row)
  })

  it.each([
    'Pull request merge rate | — | 0 of 0 merged; 0 unknown',
    'Task delivery rate | — | 0 of 0 delivered; 0 unknown',
    'Merged without a send-back | — | 0 of 0 tasks',
    'Send-backs per task | —',
    'Spec redrafts per task | —',
    'Plan change requests per task | —',
    'Questions per task | —',
    'Time to merge (median) | —',
    'Waiting on questions and gates | —',
    'Waiting at the spec gate | —',
    'Waiting on pull request review | —',
    'Waiting in total | —',
    'Cost per merged pull request (USD) | —',
    'Total spend (USD) | 0.00',
  ])('holds the row %s when there is nothing', (row) => {
    expect(rows(empty)).toContain(row)
  })

  it('says that Blocked time is left out, and counts cancelled runs', () => {
    const html = renderToStaticMarkup(<ReportView report={full} />)
    expect(html).toContain('Time spent Blocked is not counted.')
    expect(html).toContain('Cancelled runs: 7')
  })

  it('says there are no failed runs, and marks nothing incomplete', () => {
    const html = renderToStaticMarkup(<ReportView report={empty} />)
    expect(html).toContain('No failed runs.')
    expect(html).toContain('Cancelled runs: 0')
    expect(html).not.toContain('some models have no price')
  })
})

describe('the range of days', () => {
  // A zone with a clock change, so a day boundary is not always the same UTC hour.
  beforeAll(() => {
    vi.stubEnv('TZ', 'Europe/Berlin')
  })
  afterAll(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['inside a month', '2026-05-30T12:00:00Z', '2026-05-01', '2026-05-30'],
    ['across a year end', '2027-01-10T12:00:00Z', '2026-12-12', '2027-01-10'],
    ['when it is already tomorrow here', '2026-05-29T23:30:00Z', '2026-05-01', '2026-05-30'],
  ])('is by default the last 30 days, %s', (_name, now, from, to) => {
    expect(defaultDays(new Date(now))).toEqual({ from, to })
  })

  it.each([
    [
      'the start of From and of the day after To, across a month end',
      { from: '2026-01-31', to: '2026-01-31' },
      { from: '2026-01-30T23:00:00.000Z', to: '2026-01-31T23:00:00.000Z' },
    ],
    [
      'each in its own offset across a clock change',
      { from: '2026-03-29', to: '2026-03-29' },
      { from: '2026-03-28T23:00:00.000Z', to: '2026-03-29T22:00:00.000Z' },
    ],
    [
      'no From when it is cleared',
      { from: '', to: '2026-05-30' },
      { to: '2026-05-30T22:00:00.000Z' },
    ],
    [
      'no To when it is cleared',
      { from: '2026-05-01', to: '' },
      { from: '2026-04-30T22:00:00.000Z' },
    ],
    ['nothing when both are cleared', { from: '', to: '' }, {}],
  ])('is sent as %s', (_name, days, sent) => {
    expect(instants(days)).toStrictEqual(sent)
  })

  it.each([
    ['2026-05-02', '2026-05-01', true],
    ['2026-05-01', '2026-05-01', false],
    ['', '2026-05-01', false],
    ['2026-05-02', '', false],
  ])('from %s to %s is in the wrong order: %s', (from, to, wrong) => {
    expect(wrongOrder({ from, to })).toBe(wrong)
  })

  it.each([
    ['2026-05-01', '2026-05-30', 'Report shows 2026-05-01 to 2026-05-30.'],
    ['', '2026-05-30', 'Report shows everything up to 2026-05-30.'],
    ['2026-05-01', '', 'Report shows everything from 2026-05-01.'],
    ['', '', 'Report shows all time.'],
  ])('from "%s" to "%s" is announced', (from, to, text) => {
    expect(rangeText({ from, to })).toBe(text)
  })
})
