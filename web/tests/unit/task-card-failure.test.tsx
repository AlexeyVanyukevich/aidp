import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TaskCardView } from '../../src/board/TaskCardView'
import { FAILURE_LABELS } from '../../src/failure-labels'
import { FAILURE_CAUSES, type FailureCause, type TaskCard } from '../../src/types'

// The kit's published build cannot load in Node here; a badge renders its text, marked as one.
vi.mock('@zellige/react', () => ({
  Badge: ({ children, tone }: { children?: unknown; tone?: string }) => (
    <span data-badge data-tone={tone}>
      {children as string}
    </span>
  ),
}))
vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: unknown; to: string }) => (
    <a href={to}>{children as string}</a>
  ),
}))

const card = (state: TaskCard['state'], failure_cause: FailureCause | null): TaskCard => ({
  id: 't1',
  key: 'PAY-1',
  title: 'Sign the installer',
  state,
  position: 1,
  platforms: [],
  phase: null,
  attempt: null,
  models: [],
  cost_usd: 0,
  cost_complete: true,
  pr_url: null,
  question_waiting: false,
  failure_cause,
})

const render = (c: TaskCard) =>
  renderToStaticMarkup(
    <TaskCardView
      card={c}
      projectKey="PAY"
      onDragStart={() => undefined}
      onDragOver={() => undefined}
      onDrop={() => undefined}
    />,
  )

describe('the failure badge of a tile (AC13)', () => {
  it('shows one danger badge with the label of the cause and no reason', () => {
    const html = render(card('failed', 'no_commit'))
    expect(html.match(/data-badge/g)).toHaveLength(1)
    expect(html).toContain('data-tone="danger">No commit</span>')
  })
  it('shows none on a Running task', () => {
    expect(render(card('running', null))).not.toContain('data-badge')
  })
  it.each(FAILURE_CAUSES.map((cause) => ({ cause, label: FAILURE_LABELS[cause] })))(
    'has a label for $cause',
    ({ label }) => {
      expect(label.length).toBeGreaterThan(0)
    },
  )
})
