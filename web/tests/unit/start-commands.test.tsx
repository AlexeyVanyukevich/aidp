import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TestCommandChoice } from '../../src/card/CardDrawer'
import { StartCommands } from '../../src/card/StartCommands'
import type { StartOutcome, TaskView } from '../../src/types'

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [] }),
  useMutation: () => ({ mutate: () => undefined }),
  useQueryClient: () => ({}),
}))

// The kit's published build cannot load in Node here; the choice uses these two parts.
vi.mock('@zellige/react', () => ({
  Field: ({ children }: { children?: unknown }) => <div>{children as string}</div>,
  Select: ({ children }: { children?: unknown }) => <select>{children as string}</select>,
}))

const task = (start: boolean) =>
  ({
    key: 'PAY-1',
    state: 'review',
    start,
    tested_with: null,
    test_command_id: null,
    project: { key: 'PAY' },
  }) as TaskView

const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

const SENTENCE = 'Test command: the default of the spec’s Project commands'

describe('the test command of a card (AC15)', () => {
  it.each([
    { name: 'a Start task', start: true, sentence: true, choice: false },
    { name: 'another task', start: false, sentence: false, choice: true },
  ])('for $name', ({ start, sentence, choice }) => {
    const out = renderToStaticMarkup(
      <TestCommandChoice task={task(start)} onChoose={() => undefined} />,
    )
    expect(out.replaceAll('&#x27;', '’').includes(SENTENCE)).toBe(sentence)
    expect(out.includes('<select')).toBe(choice)
  })
})

describe('what became of a Start task’s commands (AC20)', () => {
  const not = (reason: string) =>
    `The board did not write these commands to PAY’s settings: ${reason}. Enter them in the settings yourself.`

  it.each<{ outcome: StartOutcome; sentence: string }>([
    { outcome: 'written', sentence: 'The board wrote these commands to PAY’s settings.' },
    { outcome: 'settings_changed', sentence: not('the settings changed since this task began') },
    { outcome: 'not_merged', sentence: not('the pull request is not merged') },
    { outcome: 'unreadable', sentence: not('the pull request could not be read') },
    { outcome: 'no_pr', sentence: not('there is no pull request') },
  ])('says it for $outcome', ({ outcome, sentence }) => {
    const out = text(
      renderToStaticMarkup(
        <StartCommands
          projectKey="PAY"
          result={{
            outcome,
            setup: 'npm ci',
            tests: [
              { name: 'tests', command: 'npm test', default: true },
              { name: 'e2e', command: 'npm run e2e', default: false },
            ],
          }}
        />,
      ),
    )
    expect(out).toContain(sentence)
    expect(out).toContain('Setup: npm ci')
    expect(out).toContain('Test tests (default): npm test')
    expect(out).toContain('Test e2e: npm run e2e')
  })

  it('says a project has no setup command', () => {
    const out = renderToStaticMarkup(
      <StartCommands projectKey="PAY" result={{ outcome: 'written', setup: null, tests: [] }} />,
    )
    expect(text(out)).toContain('Setup: none')
  })
})
