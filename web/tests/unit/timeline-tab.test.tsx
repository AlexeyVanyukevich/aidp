import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TimelineTab } from '../../src/card/TimelineTab'
import type { TaskView } from '../../src/types'

vi.mock('@zellige/react', () => ({
  Field: ({ label, children }: { label: string; children?: unknown }) => (
    <div>
      <label>{label}</label>
      {children as string}
    </div>
  ),
  Select: ({ children }: { children?: unknown }) => <select>{children as string}</select>,
  Loading: () => <p>Loading</p>,
  Badge: ({ children }: { children?: unknown }) => <span>{children as string}</span>,
  Empty: ({ title }: { title: string }) => <p>{title}</p>,
  Trouble: ({ title }: { title: string }) => <p>{title}</p>,
}))

const phase = (id: string, name: string, attempt: number, summary: string) => ({
  id,
  name,
  attempt,
  agent: 'a',
  model: 'm',
  status: 'succeeded',
  summary_md: summary,
  started_at: `2026-12-01T10:0${attempt}:00Z`,
  ended_at: null,
  interrupted: false,
})
const report = (id: string, phaseId: string, tests: unknown[]) => ({
  id,
  kind: 'build_report',
  phase_id: phaseId,
  body_md: '',
  uri: null,
  data: { tests, base_runs: [] },
  copied_from_run: null,
})
const fail = (name: string) => ({
  name,
  command: 'c',
  way: 'before_code',
  failing_line: 'l',
})
const event = (id: string, phaseId: string) => ({
  id,
  phase_id: phaseId,
  ts: '2026-12-01T10:00:30Z',
  type: 'tool_call',
  agent: 'a',
  model: null,
  tool: 'Bash',
  target: 'ls',
  status: null,
  duration_ms: null,
  usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  payload: {},
})

const render = () => {
  const client = new QueryClient()
  const run = {
    id: 'r1',
    number: 1,
    kind: 'delivery',
    status: 'succeeded',
    branch: 'b',
    pr_number: null,
    pr_url: null,
    failure_reason: null,
    fix_loops: 0,
    created_at: '2026-12-01T10:00:00Z',
    started_at: null,
    ended_at: null,
    spec_version: 1,
    current_phase: null,
    phases: [
      phase('p1', 'build', 1, 'SUMMARY-ONE'),
      phase('p2', 'build', 1, 'SUMMARY-TWO'),
      phase('p3', 'build', 1, 'SUMMARY-THREE'),
      phase('pv', 'verify', 1, 'SUMMARY-VERIFY'),
    ],
    artifacts: [report('b1', 'p1', [fail('only-in-p1')]), report('b2', 'p2', [fail('only-in-p2')])],
  }
  client.setQueryData(['runs', 't1'], [run])
  client.setQueryData(
    ['events', 'r1'],
    ['p1', 'p2', 'p3', 'pv'].map((p, i) => event(`e${i}`, p)),
  )
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TimelineTab task={{ id: 't1' } as unknown as TaskView} />
    </QueryClientProvider>,
  )
}

describe('Build bands in the Timeline (AC5)', () => {
  const out = render()
  const band = (summary: string) => {
    const start = out.indexOf(summary)
    const next = out.indexOf('<section', start)
    return out.slice(start, next === -1 ? undefined : next)
  }
  it('holds the table between the summary and the step list', () => {
    const one = band('SUMMARY-ONE')
    expect(one.indexOf('<caption>Build 1</caption>')).toBeGreaterThan(-1)
    expect(one.indexOf('<caption>Build 1</caption>')).toBeLessThan(one.indexOf('<ol>'))
  })
  it("shows a second band of the same attempt only its own phase's entries", () => {
    const two = band('SUMMARY-TWO')
    expect(two).toContain('only-in-p2')
    expect(two).not.toContain('only-in-p1')
    expect(band('SUMMARY-ONE')).not.toContain('only-in-p2')
  })
  it('says so for a Build band with none', () => {
    expect(band('SUMMARY-THREE')).toContain('No build report saved.')
  })
  it('shows a Verify band neither', () => {
    const verify = band('SUMMARY-VERIFY')
    expect(verify).not.toContain('No build report saved.')
    expect(verify).not.toContain('<caption>')
  })
})

const failureRow = (id: string, over: Record<string, unknown>) => ({
  id,
  final: false,
  stage: 'tests',
  phase: 'build',
  phase_id: 'p1',
  attempt: 1,
  cause: 'test_command',
  reason: 'the test command failed',
  detail: { command: 'npm test' },
  created_at: '2026-12-01T10:05:00Z',
  ...over,
})

const renderRuns = (runs: Record<string, unknown>[], events: unknown[]) => {
  const client = new QueryClient()
  client.setQueryData(['runs', 't1'], runs)
  client.setQueryData(['events', runs[0]!.id], events)
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TimelineTab task={{ id: 't1' } as unknown as TaskView} />
    </QueryClientProvider>,
  )
}

const failedRun = (failures: unknown[], over: Record<string, unknown> = {}) => ({
  id: 'r1',
  number: 1,
  kind: 'delivery',
  status: 'failed',
  branch: 'b',
  pr_number: null,
  pr_url: null,
  failure_reason: 'raw text',
  fix_loops: 0,
  created_at: '2026-12-01T10:00:00Z',
  started_at: null,
  ended_at: null,
  spec_version: 1,
  current_phase: null,
  phases: [phase('p1', 'build', 1, 'SUMMARY-ONE'), phase('pv', 'verify', 1, 'SUMMARY-VERIFY')],
  artifacts: [],
  failures,
  ...over,
})

describe('failure rows in the Timeline (AC15)', () => {
  const failureEvent = { ...event('ef', 'p1'), tool: 'run_failure', target: 'RUNFAILURE-STEP' }
  const out = renderRuns(
    [
      failedRun([
        failureRow('f1', {}),
        failureRow('f2', {
          final: true,
          phase: 'verify',
          phase_id: 'pv',
          cause: 'attempt_limit',
          reason: 'verify failed on attempt 3',
          detail: null,
        }),
        failureRow('f3', {
          final: true,
          phase: null,
          phase_id: null,
          cause: 'other',
          reason: 'LOOSE-REASON',
          detail: null,
        }),
      ]),
    ],
    [event('e1', 'p1'), failureEvent],
  )
  const band = (summary: string) => {
    const start = out.indexOf(summary)
    const next = out.indexOf('<section', start)
    return out.slice(start, next === -1 ? undefined : next)
  }
  it('shows a Build row after its summary with a Detail disclosure', () => {
    const build = band('SUMMARY-ONE')
    expect(build).toContain('Test command:')
    expect(build).toContain('the test command failed')
    expect(build).toContain('<summary>Detail</summary>')
  })
  it('marks the final row of the Verify band as the end of the run', () => {
    const verify = band('SUMMARY-VERIFY')
    expect(verify).toContain('Attempt limit:')
    expect(verify).toContain('the run ended here')
  })
  it('shows a row with no phase in the Runner section', () => {
    expect(out.slice(out.indexOf('>Runner<'))).toContain('LOOSE-REASON')
  })
  it('draws no step for a run_failure event', () => {
    expect(out).not.toContain('RUNFAILURE-STEP')
  })
  it('shows the final row reason on the Failed line', () => {
    expect(out).toContain('<strong>Failed:</strong> verify failed on attempt 3')
  })
  it('keeps the failure_reason of a run with no rows', () => {
    const old = renderRuns([failedRun([])], [])
    expect(old).toContain('<strong>Failed:</strong> raw text')
  })
})
