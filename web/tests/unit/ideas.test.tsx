import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ProposalCard, type CardProposal } from '../../src/card/ProposalCard'
import { endedText, failedText, lookingText, noteProblem } from '../../src/routes/Ideas'
import { keysFor } from '../../src/stream'

// The kit's published build cannot load in Node here.
vi.mock('@zellige/react', () => ({
  Badge: ({ children }: { children?: unknown }) => <span data-badge>{children as string}</span>,
  Button: ({ children }: { children?: unknown }) => <button>{children as string}</button>,
  Empty: () => null,
  Field: () => null,
  Markdown: () => null,
  Notice: () => null,
  Textarea: () => null,
  Radio: () => null,
  RadioGroup: () => null,
}))
vi.mock('react-router', () => ({ Link: () => null, useParams: () => ({}) }))

const TOO_LONG = 'Keep the focus note to 1,000 characters.'

describe('the focus note', () => {
  it.each([
    { name: 'none', note: '', problem: undefined },
    { name: '1,000 characters', note: 'x'.repeat(1000), problem: undefined },
    { name: 'spaces around 1,000', note: ` ${'x'.repeat(1000)} `, problem: undefined },
    { name: '1,001 characters', note: 'x'.repeat(1001), problem: TOO_LONG },
  ])('$name', ({ note, problem }) => expect(noteProblem(note)).toBe(problem))
})

describe('what the page says of a request', () => {
  it.each([
    { name: 'running', said: () => lookingText(2), text: 'Looking for ideas (Ideas run 2)…' },
    { name: 'no idea', said: () => endedText(1, 0), text: 'Ideas run 1 proposed 0 ideas.' },
    { name: 'one idea', said: () => endedText(1, 1), text: 'Ideas run 1 proposed 1 idea.' },
    { name: 'two ideas', said: () => endedText(3, 2), text: 'Ideas run 3 proposed 2 ideas.' },
    {
      name: 'a failure',
      said: () => failedText(2, 'the runner stopped'),
      text: 'Ideas run 2 failed: the runner stopped.',
    },
  ])('$name', ({ said, text }) => expect(said()).toBe(text))
})

describe('the ideas notice', () => {
  it('refreshes the project’s ideas', () => {
    expect(keysFor({ topic: 'ideas.updated', key: 'PAY' })).toEqual([['ideas', 'PAY']])
  })
})

describe('the mockups notice', () => {
  it('refreshes the project’s mockups queries', () => {
    expect(keysFor({ topic: 'mockups.updated', key: 'PAY' })).toEqual([['mockups', 'PAY']])
  })
})

describe('the card of an idea (AC24)', () => {
  const idea: CardProposal = {
    id: 'p1',
    phase: 'ideas',
    number: 1,
    project: 'AIDP',
    title: 'Cap the retry delay',
    description_md: 'd',
    kind: 'improvement',
    platforms: [],
    related: false,
    bearing_md: null,
    workaround_md: null,
    offered: ['file', 'dismiss'],
    outcome: null,
    filed_task: null,
    created_at: '2026-12-21T10:00:00Z',
    settled_at: null,
  }
  const html = () =>
    renderToStaticMarkup(
      <ProposalCard
        proposal={idea}
        level={3}
        idea
        helps={[]}
        busyVariant={undefined}
        headingRef={() => undefined}
        onSettle={() => undefined}
        onAsk={() => undefined}
      />,
    )

  it('has an h3, its kind and outcome, and no word of a relation or a phase', () => {
    const shown = html()
    expect(shown).toContain('<h3')
    expect([...shown.matchAll(/<span data-badge="true">([^<]*)</g)].map((m) => m[1])).toEqual([
      'improvement',
      'open',
    ])
    expect(shown).toContain('To AIDP')
    expect(shown).not.toContain('proposed in')
  })
})
