import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../src/api'
import { attachProblem, PrTab } from '../../src/card/PrTab'
import { SendBack, sendBackHint, SEND_BACK_BLANK } from '../../src/card/SendBack'
import { sendBackShown } from '../../src/card/blocks'
import type { PrReviewResult } from '../../src/card/approvals'
import type { TaskView } from '../../src/types'

// The kit's published build cannot load in Node here; the section uses these few parts.
vi.mock('@zellige/react', () => ({
  Field: ({
    label,
    hint,
    error,
    children,
  }: {
    label: string
    hint?: string
    error?: string
    children?: unknown
  }) => (
    <div data-field>
      <label>{label}</label>
      {hint !== undefined && <p data-hint>{hint}</p>}
      {error !== undefined && <p data-error>{error}</p>}
      {children as string}
    </div>
  ),
  Input: ({ value }: { value: string }) => <input defaultValue={value} />,
  Textarea: ({ value }: { value: string }) => <textarea defaultValue={value} />,
  Button: ({ children, busy }: { children?: unknown; busy?: boolean }) => (
    <button aria-busy={busy === true ? 'true' : 'false'}>{children as string}</button>
  ),
  RadioGroup: ({ label, children }: { label: string; children?: unknown }) => (
    <div role="radiogroup" aria-label={label}>
      {children as string}
    </div>
  ),
  Loading: () => <p>Loading</p>,
  Badge: ({ children }: { children?: unknown }) => <span>{children as string}</span>,
  Empty: ({ title }: { title: string }) => <p>{title}</p>,
  Radio: ({ children }: { children?: unknown }) => <label>{children as string}</label>,
}))

const REVIEW: { result: PrReviewResult; createdAt: string } = {
  createdAt: '2026-11-20T10:30:00Z',
  result: {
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
    ],
    next_step: 'fix_by_hand',
    reasoning: 'r',
    unsure: 'u',
    commit: 'abcdef0123456789',
    skipped: [],
  } as unknown as PrReviewResult,
}

const html = (review?: typeof REVIEW) =>
  renderToStaticMarkup(
    <SendBack branch="board/PAY-1-r1" review={review} busy={false} onSend={() => undefined} />,
  )

describe('the Send back with changes section', () => {
  it('holds an h3, the field named Changes to make with its hint, and the button', () => {
    const out = html()
    expect(out).toMatch(/<h3[^>]*>Send back with changes<\/h3>/)
    expect(out).toContain('<label>Changes to make</label>')
    const hint =
      'A builder makes these on board/PAY-1-r1; Verify runs again before the card returns to Review.'
    expect(sendBackHint('board/PAY-1-r1')).toBe(hint)
    expect(out).toContain(`<p data-hint="true">${hint}</p>`)
    expect(out).toMatch(/<button[^>]*>Send back<\/button>/)
    expect(out).not.toContain('<h4')
  })

  it('offers Use the pull request review only when a review exists', () => {
    expect(html()).not.toContain('Use the pull request review')
    expect(html(REVIEW)).toContain('Use the pull request review')
  })

  it('names the error a blank field gets', () => {
    expect(SEND_BACK_BLANK).toBe('Say what to change.')
  })
})

describe('where the section shows', () => {
  const rows: [TaskView['state'], boolean, boolean][] = [
    ['review', true, true],
    ['review', false, false],
    ['done', true, false],
    ['failed', true, false],
    ['running', true, false],
    ['ready', true, false],
  ]
  it.each(rows)('state %s, pull request %s: shown %s', (state, hasPr, shown) => {
    expect(sendBackShown(state, hasPr)).toBe(shown)
  })
})

describe('the PR tab of a card back in Review after a failed continuing run (AC16)', () => {
  it('shows the link, the branch, the failure reason, Review pull request and Send back', () => {
    const client = new QueryClient()
    const run = {
      id: 'r2',
      number: 2,
      kind: 'delivery',
      status: 'failed',
      branch: 'board/PAY-1-r1',
      pr_number: 7,
      pr_url: 'https://github.com/o/p/pull/7',
      failure_reason: 'the build made no commit on attempt 3',
      phases: [],
      artifacts: [],
    }
    client.setQueryData(['runs', 't1'], [run])
    client.setQueryData(['helps', 't1'], [])
    client.setQueryData(['pr-files', 'r2'], { files: [] })
    const task = {
      id: 't1',
      key: 'PAY-1',
      state: 'review',
      has_pull_request: true,
      block: null,
    } as unknown as TaskView
    const out = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PrTab
          task={task}
          onProblem={() => undefined}
          onAnnounce={() => undefined}
          onMoved={() => undefined}
        />
      </QueryClientProvider>,
    )
    expect(out).toContain('href="https://github.com/o/p/pull/7"')
    expect(out).toContain('board/PAY-1-r1')
    expect(out).toContain('The last run did not finish: the build made no commit on attempt 3')
    expect(out).toContain('Review pull request')
    expect(out).toMatch(/<h3[^>]*>Send back with changes<\/h3>/)
  })
})

describe("the Owner's notes table on the PR tab (AC9)", () => {
  const NOTES = [
    { note: 'approval', point: 'Correct line 51', status: 'kept', evidence: 'changed' },
    { note: 'approval', point: 'Add a test', status: 'dropped', evidence: 'none added' },
    { note: 'approval', point: 'Skip the doc', status: 'ruled_out', evidence: 'the plan says no' },
    {
      note: 'plan',
      point: 'Read it from the spec',
      status: 'owner',
      evidence: 'not checkable in a run: needs eyes',
    },
  ]
  const render = (data: Record<string, unknown>) => {
    const client = new QueryClient()
    const run = {
      id: 'r2',
      number: 2,
      kind: 'delivery',
      status: 'succeeded',
      branch: 'board/PAY-1-r1',
      pr_number: 7,
      pr_url: 'https://github.com/o/p/pull/7',
      failure_reason: null,
      phases: [],
      artifacts: [
        { id: 'a1', kind: 'verify_report', phase_id: 'p', body_md: 'x', uri: null, data },
      ],
    }
    client.setQueryData(['runs', 't1'], [run])
    client.setQueryData(['helps', 't1'], [])
    client.setQueryData(['pr-files', 'r2'], { files: [] })
    const task = { id: 't1', key: 'PAY-1', state: 'review', has_pull_request: true, block: null }
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PrTab
          task={task as unknown as TaskView}
          onProblem={() => undefined}
          onAnnounce={() => undefined}
          onMoved={() => undefined}
        />
      </QueryClientProvider>,
    )
  }
  const CRITERIA = [{ id: 'AC1', status: 'pass', evidence: 'ok' }]

  it('renders a captioned table with four column headers and a row per entry', () => {
    const out = render({ summary: 's', criteria: CRITERIA, notes: NOTES })
    expect(out).toContain('<caption>Owner&#x27;s notes</caption>')
    const table = out.slice(
      out.indexOf('<caption>Owner&#x27;s notes</caption>'),
      out.indexOf('<section', out.indexOf('Owner&#x27;s notes')),
    )
    for (const head of ['Note', 'Point', 'Verdict', 'Evidence'])
      expect(table).toContain(`<th scope="col">${head}</th>`)
    expect(table.match(/<tr>/g)).toHaveLength(NOTES.length + 1)
    for (const text of ['kept', 'dropped', 'ruled out', 'owner'])
      expect(table).toContain(`<span>${text}</span>`)
    expect(table).toContain('Spec approval')
    expect(table).toContain('Plan approval')
    expect(out.indexOf('<caption>Verify report</caption>')).toBeLessThan(
      out.indexOf('<caption>Owner&#x27;s notes</caption>'),
    )
    expect(table).not.toMatch(/<(button|a|input|h[1-6])[ >]/)
  })

  it.each([
    ['no notes field', { summary: 's', criteria: CRITERIA }],
    ['an empty notes array', { summary: 's', criteria: CRITERIA, notes: [] }],
  ])('renders no such table for %s', (_name, data) => {
    expect(render(data)).not.toContain('Owner&#x27;s notes')
  })
})

describe('the Build proofs section on the PR tab (AC3, AC4)', () => {
  const phase = (id: string, name: string, attempt: number) => ({
    id,
    name,
    attempt,
    agent: 'a',
    model: 'm',
    status: 'succeeded',
    summary_md: null,
    started_at: '2026-12-01T10:00:00Z',
    ended_at: null,
    interrupted: false,
  })
  const report = (id: string, phaseId: string, data: unknown) => ({
    id,
    kind: 'build_report',
    phase_id: phaseId,
    body_md: '',
    uri: null,
    data,
    copied_from_run: null,
  })
  const run = (id: string, over: Record<string, unknown>) => ({
    id,
    number: 1,
    kind: 'delivery',
    status: 'succeeded',
    branch: 'board/PAY-1-r1',
    pr_number: 7,
    pr_url: 'https://github.com/o/p/pull/7',
    failure_reason: null,
    phases: [],
    artifacts: [],
    ...over,
  })
  const render = (runs: unknown[]) => {
    const client = new QueryClient()
    client.setQueryData(['runs', 't1'], runs)
    client.setQueryData(['helps', 't1'], [])
    client.setQueryData(['pr-files', 'r2'], { files: [] })
    const task = { id: 't1', key: 'PAY-1', state: 'review', has_pull_request: true, block: null }
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PrTab
          task={task as unknown as TaskView}
          onProblem={() => undefined}
          onAnnounce={() => undefined}
          onMoved={() => undefined}
        />
      </QueryClientProvider>,
    )
  }
  const verify = {
    id: 'v',
    kind: 'verify_report',
    phase_id: 'pv',
    body_md: '',
    uri: null,
    data: { summary: 's', criteria: [{ id: 'AC1', status: 'pass', evidence: 'ok' }] },
  }
  const phases = [phase('p1', 'build', 1), phase('p2', 'build', 2)]
  const failing = {
    name: 'a.test.ts adds',
    command: 'npx vitest run a',
    way: 'before_code',
    failing_line: 'AssertionError: x',
    stubs: [
      { file: 'src/a.ts', name: 'add', kept: 'stubbed' },
      { file: 'src/b.ts', kept: 'whole' },
      { file: 'src/a.ts', name: 'add', kept: 'partial', removed: 'the <wake> lines' },
    ],
    changed_assertions: true,
  }
  const cannot = { name: 'b.test.ts', reason: 'cannot_run', why: 'no browser' }
  const baseRun = {
    criterion: 'AC2',
    command: 'npx vitest run',
    base_commit: 'abc1234',
    runs: 3,
    passed: 0,
    failed: 3,
    quoted_lines: ['Tests 3 failed', 'Test Files 1 failed'],
  }

  it('renders the tables of two attempts after the Verify report', () => {
    const out = render([
      run('r2', {
        phases,
        artifacts: [
          verify,
          report('b1', 'p1', { tests: [failing], base_runs: [] }),
          report('b2', 'p2', { tests: [cannot], base_runs: [baseRun] }),
        ],
      }),
    ])
    const at = (s: string) => out.indexOf(s)
    expect(out).toMatch(/<h3[^>]*>Build proofs<\/h3>/)
    expect(at('<caption>Verify report</caption>')).toBeLessThan(at('Build proofs'))
    expect(at('Build proofs')).toBeLessThan(at('<caption>Build 1</caption>'))
    expect(at('<caption>Build 1</caption>')).toBeLessThan(at('<caption>Build 2</caption>'))
    expect(at('<caption>Build 2</caption>')).toBeLessThan(
      at('<caption>Build 2 base runs</caption>'),
    )
    const proofs = out.slice(at('Build proofs'))
    for (const head of ['Test', 'Proof', 'Evidence'])
      expect(proofs).toContain(`<th scope="col">${head}</th>`)
    for (const head of ['Criterion', 'Counts'])
      expect(proofs).toContain(`<th scope="col">${head}</th>`)
    expect(proofs).toContain('<th scope="row">a.test.ts adds</th>')
    expect(proofs).toContain('<span>before code</span>')
    expect(proofs).toContain('<span>cannot run</span>')
    expect(proofs).toContain('<code>npx vitest run a</code>')
    expect(proofs).toContain('<code>AssertionError: x</code>')
    expect(proofs).toMatch(/<li>stubbed: src\/a\.ts add<\/li>/)
    expect(proofs).toMatch(/<li>kept whole: src\/b\.ts<\/li>/)
    expect(proofs).toContain('<li>kept in part: src/a.ts add, removed: the &lt;wake&gt; lines</li>')
    expect(proofs).toContain('Assertions changed')
    expect(proofs).toContain('3 runs, 0 passed, 3 failed')
    expect(proofs).toContain('<code>Tests 3 failed</code>')
    expect(proofs).not.toMatch(/<(button|input)[ >]/)
  })

  interface Case {
    name: string
    runs: unknown[]
    has: string[]
    hasNot: string[]
  }
  const EARLIER = 'Proofs saved by an earlier run are on that run’s Timeline.'
  const EMPTY = 'No Build of this run saved a build report.'
  const CASES: Case[] = [
    {
      name: 'a run with no build_report artifact',
      runs: [run('r2', { phases, artifacts: [verify] })],
      has: ['Build proofs', EMPTY],
      hasNot: [EARLIER],
    },
    {
      name: 'an attempt with only base runs',
      runs: [
        run('r2', {
          phases,
          artifacts: [verify, report('b1', 'p1', { tests: [], base_runs: [baseRun] })],
        }),
      ],
      has: ['<caption>Build 1 base runs</caption>'],
      hasNot: ['<caption>Build 1</caption>', EMPTY],
    },
    {
      name: 'an earlier delivery run',
      runs: [run('r2', { phases, artifacts: [verify] }), run('r1', { number: 0 })],
      has: [EARLIER],
      hasNot: [],
    },
    {
      name: 'build reports and no Verify report',
      runs: [
        run('r2', {
          phases,
          artifacts: [report('b1', 'p1', { tests: [failing], base_runs: [] })],
        }),
      ],
      has: ['Build proofs', '<caption>Build 1</caption>'],
      hasNot: ['<caption>Verify report</caption>', EARLIER],
    },
  ]
  it.each(CASES)('$name', ({ runs, has, hasNot }) => {
    const out = render(runs)
    for (const s of has) expect(out).toContain(s)
    for (const s of hasNot) expect(out).not.toContain(s)
  })
})

// A run that had neither a token nor gh ends on its pushed branch: the tab names the branch, lets
// the owner attach a pull request, and keeps the run's reports; what needs a pull request goes.
describe('the PR tab of a card whose run opened no pull request', () => {
  const REPORT = {
    id: 'a1',
    kind: 'verify_report',
    phase_id: 'p',
    body_md: 'x',
    uri: null,
    data: { summary: 's', criteria: [{ id: 'AC1', status: 'pass', evidence: 'ok' }] },
  }
  const render = (
    run: { pr_number: number | null; pr_url: string | null },
    task: { state: TaskView['state']; has_pull_request: boolean },
  ) => {
    const client = new QueryClient()
    client.setQueryData(
      ['runs', 't1'],
      [
        {
          id: 'r1',
          number: 1,
          kind: 'delivery',
          status: 'succeeded',
          branch: 'board/PAY-1-r1',
          failure_reason: null,
          phases: [],
          artifacts: [REPORT],
          ...run,
        },
      ],
    )
    client.setQueryData(['helps', 't1'], [])
    client.setQueryData(['pr-files', 'r1'], { files: [] })
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PrTab
          task={{ id: 't1', key: 'PAY-1', block: null, ...task } as unknown as TaskView}
          onProblem={() => undefined}
          onAnnounce={() => undefined}
          onMoved={() => undefined}
        />
      </QueryClientProvider>,
    )
  }
  const NONE = { pr_number: null, pr_url: null }
  const PR = { pr_number: 7, pr_url: 'https://github.com/o/p/pull/7' }

  it('in Review, names the pushed branch, offers to find or attach one, and keeps the reports', () => {
    const out = render(NONE, { state: 'review', has_pull_request: false })
    expect(out).toContain('No pull request was opened for the branch <code>board/PAY-1-r1</code>.')
    expect(out).not.toContain('GitHub CLI')
    expect(out).toMatch(/<button[^>]*>Find pull request<\/button>/)
    expect(out).toContain('<label>Pull request number or URL</label>')
    expect(out).toMatch(/<button[^>]*>Attach pull request<\/button>/)
    expect(out).toContain('<caption>Verify report</caption>')
    expect(out).toMatch(/<h3[^>]*>Build proofs<\/h3>/)
    expect(out).not.toContain('Files changed')
    expect(out).not.toContain('Send back with changes')
    expect(out).not.toContain('Review pull request')
    expect(out).not.toContain('<a ')
    expect(out.indexOf('No pull request was opened')).toBeLessThan(
      out.indexOf('<caption>Verify report</caption>'),
    )
  })

  // Send back follows the card's pull request, not the tab's having a run to show.
  it('offers no Send back when the card has no pull request, whatever the run holds', () => {
    expect(render(PR, { state: 'review', has_pull_request: false })).not.toContain(
      'Send back with changes',
    )
  })

  it('with a pull request in Review, is as before: the link, Files changed, Send back', () => {
    const out = render(PR, { state: 'review', has_pull_request: true })
    expect(out).toContain('href="https://github.com/o/p/pull/7"')
    expect(out).toMatch(/<h3[^>]*>Files changed<\/h3>/)
    expect(out).toMatch(/<h3[^>]*>Send back with changes<\/h3>/)
    expect(out).not.toContain('No pull request was opened')
    expect(out).not.toContain('Find pull request')
  })

  it('in Done with no pull request, still reads Closed without a pull request.', () => {
    const out = render(NONE, { state: 'done', has_pull_request: false })
    expect(out).toContain('Closed without a pull request.')
    expect(out).not.toContain('No pull request was opened')
  })
})

describe('why an attach failed when GitHub could not be asked', () => {
  it.each([
    [
      'a refused token',
      { stderr: 'Bad credentials' },
      'The pull request could not be read from GitHub: Bad credentials',
    ],
    [
      'no token',
      { stderr: 'the project has no GitHub token: save one in its settings' },
      'The pull request could not be read from GitHub: the project has no GitHub token: save one in its settings',
    ],
    ['an empty reason', { stderr: '' }, 'GitHub did not answer.'],
    ['no reason', undefined, 'GitHub did not answer.'],
  ])('names the cause: %s', (_, details, expected) => {
    const error = new ApiError(502, 'gh_failed', 'gh failed', details)
    expect(attachProblem(error, 'board/PAY-1', false)).toBe(expected)
    expect(attachProblem(error, 'board/PAY-1', true)).toBe(expected)
  })
})
