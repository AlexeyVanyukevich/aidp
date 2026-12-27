import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { RunnerList } from '../../src/runners/RunnerList'
import { RunnerRemovalBody } from '../../src/runners/RemoveRunnerDialog'
import type { RunnerView } from '../../src/types'

// The kit's published build cannot load in Node here.
vi.mock('@zellige/react', () => ({
  Badge: ({ children }: { children?: unknown }) => <span>{children as string}</span>,
  Button: ({ children }: { children?: unknown }) => <button>{children as string}</button>,
  Loading: () => <p data-loading>Loading</p>,
  Notice: ({ children }: { children?: unknown }) => <output>{children as string}</output>,
}))

const noop = () => Promise.resolve()

const list = (runners: RunnerView[] | undefined, failed = false) =>
  renderToStaticMarkup(
    <RunnerList
      runners={runners}
      failed={failed}
      projects={[]}
      onSave={noop}
      onRemove={() => {}}
    />,
  )

const RUNNER: RunnerView = {
  id: 'r1',
  name: 'laptop',
  projects: 'all',
  connected: false,
  last_seen_at: null,
  unfinished_runs: 0,
}

describe('the runners list (AC34)', () => {
  it.each([
    {
      state: 'with no runners',
      html: () => list([]),
      shown: 'You have no runners. Without one, your runs on this board wait.',
    },
    { state: 'while loading', html: () => list(undefined), shown: 'data-loading' },
    {
      state: 'after a load failure',
      html: () => list(undefined, true),
      shown: 'Your runners could not be loaded.',
    },
  ])('says so $state', ({ html, shown }) => {
    expect(html()).toContain(shown)
  })

  it.each([
    { runner: {}, shown: ['Never connected', 'All my projects', 'No unfinished runs'] },
    { runner: { connected: true, unfinished_runs: 1 }, shown: ['Connected', '1 unfinished run<'] },
    {
      runner: {
        last_seen_at: '2026-12-27T12:00:00.000Z',
        projects: ['AIDP', 'CHR'],
        unfinished_runs: 12,
      },
      shown: ['Offline, last seen ', 'AIDP, CHR', '12 unfinished runs'],
    },
  ])('shows a runner as $shown', ({ runner, shown }) => {
    const html = list([{ ...RUNNER, ...runner }])
    for (const text of ['laptop', 'Edit laptop', 'Remove laptop', ...shown])
      expect(html).toContain(text)
  })
})

describe('the runner removal dialog’s body (AC47)', () => {
  it.each([
    { count: 0, sentences: ['No unfinished runs will fail.'] },
    {
      count: 1,
      sentences: [
        '1 unfinished run it holds will fail. Work not pushed stays only on that machine.',
      ],
    },
    {
      count: 3,
      sentences: [
        '3 unfinished runs it holds will fail. Work not pushed stays only on that machine.',
      ],
    },
  ])('says exactly what $count runs mean', ({ count, sentences }) => {
    expect(renderToStaticMarkup(<RunnerRemovalBody count={count} />)).toBe(
      [...sentences, 'Its key stops working at once.'].map((s) => `<p>${s}</p>`).join(''),
    )
  })
})
