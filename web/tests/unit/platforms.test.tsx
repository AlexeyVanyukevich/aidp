import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TaskCardView } from '../../src/board/TaskCardView'
import { warningLine } from '../../src/platforms'
import type { Platform, TaskCard, TaskView } from '../../src/types'

// The kit's published build cannot load in Node here; a badge renders its text, marked as one.
vi.mock('@zellige/react', () => ({
  Badge: ({ children }: { children?: unknown }) => <span data-badge>{children as string}</span>,
}))
vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: unknown; to: string }) => (
    <a href={to}>{children as string}</a>
  ),
}))

const card = (platforms: Platform[]): TaskCard => ({
  id: 't1',
  key: 'PAY-1',
  title: 'Sign the installer',
  state: 'backlog',
  position: 1,
  platforms,
  phase: null,
  attempt: null,
  models: [],
  cost_usd: 0,
  cost_complete: true,
  pr_url: null,
  question_waiting: false,
})

describe('the platform badges of a card', () => {
  it.each<{ platforms: Platform[]; badges: string[] }>([
    { platforms: [], badges: [] },
    { platforms: ['windows'], badges: ['Windows'] },
    { platforms: ['windows', 'ubuntu'], badges: ['Windows', 'Ubuntu'] },
    { platforms: ['windows', 'macos', 'ubuntu'], badges: [] },
  ])('for $platforms are $badges', ({ platforms, badges }) => {
    const html = renderToStaticMarkup(
      <TaskCardView
        card={card(platforms)}
        projectKey="PAY"
        onDragStart={() => undefined}
        onDragOver={() => undefined}
        onDrop={() => undefined}
      />,
    )
    const shown = [...html.matchAll(/<span data-badge="true">([^<]*)<\/span>/g)].map(
      (match) => match[1],
    )
    expect(shown).toEqual(badges)
  })
})

describe('the warning line', () => {
  interface Row {
    platforms: Platform[]
    host: TaskView['host_os']
    line: string | null
  }
  it.each<Row>([
    {
      platforms: ['windows'],
      host: 'macos',
      line: 'This task is specific to Windows; this board runs on macOS.',
    },
    {
      platforms: ['windows', 'ubuntu'],
      host: 'macos',
      line: 'This task is specific to Windows and Ubuntu; this board runs on macOS.',
    },
    {
      platforms: ['macos'],
      host: 'windows',
      line: 'This task is specific to macOS; this board runs on Windows.',
    },
    { platforms: ['ubuntu'], host: 'linux', line: null },
    { platforms: ['windows', 'macos'], host: 'macos', line: null },
    { platforms: [], host: 'macos', line: null },
    { platforms: ['windows', 'macos', 'ubuntu'], host: 'macos', line: null },
    { platforms: ['windows'], host: null, line: null },
  ])('for $platforms on $host is $line', ({ platforms, host, line }) => {
    expect(warningLine(platforms, host)).toBe(line)
  })
})
