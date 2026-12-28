import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  runnerWaitLine,
  waitingAnnouncement,
  WaitingLines,
  waitingLine,
  waitingLines,
} from '../../src/card/waiting'
import type { RunnerWait } from '../../src/types'

interface Row {
  name: string
  waiting: { keys: string[]; one_frees: boolean } | null
  line: string | null
}
const rows: Row[] = [
  { name: 'null', waiting: null, line: null },
  {
    name: 'one key',
    waiting: { keys: ['AIDP-12'], one_frees: true },
    line: "Waiting for AIDP-12's run to finish.",
  },
  {
    name: 'two keys, either frees',
    waiting: { keys: ['AIDP-12', 'AIDP-14'], one_frees: true },
    line: 'Waiting for one of these runs to finish: AIDP-12, AIDP-14.',
  },
  {
    name: 'two keys, neither frees alone',
    waiting: { keys: ['AIDP-12', 'AIDP-14'], one_frees: false },
    line: 'Waiting for runs to finish: AIDP-12, AIDP-14.',
  },
]

describe('waitingLine', () => {
  it.each(rows)('$name (AC14)', ({ waiting, line }) => {
    expect(waitingLine(waiting)).toBe(line)
  })
})

describe('runnerWaitLine (AC37)', () => {
  it.each<{ name: string; wait: RunnerWait | null; line: string | null }>([
    { name: 'nothing waiting', wait: null, line: null },
    {
      name: 'the viewer’s work, no runner',
      wait: { reason: 'none_connected', email: null },
      line: 'Waiting for your runner: none that serves this project is connected.',
    },
    {
      name: 'another’s work, no runner',
      wait: { reason: 'none_connected', email: 'ana@example.com' },
      line: "Waiting for ana@example.com's runner: none that serves this project is connected.",
    },
    {
      name: 'the viewer’s held work',
      wait: { reason: 'holder_offline', email: null, name: 'laptop' },
      line: 'Waiting for your runner laptop, which is offline.',
    },
    {
      name: 'another’s held work',
      wait: { reason: 'holder_offline', email: 'ana@example.com', name: 'laptop' },
      line: "Waiting for ana@example.com's runner laptop, which is offline.",
    },
    {
      name: 'no signed-in starter',
      wait: { reason: 'no_starter' },
      line: 'No runner can take this run: no signed-in person started it. Cancel it and start it again.',
    },
  ])('$name', ({ wait, line }) => {
    expect(runnerWaitLine(wait)).toBe(line)
  })
})

describe('a runner named by a generated id (AC12)', () => {
  it('names it on the card', () => {
    const lines = waitingLines(null, {
      reason: 'holder_offline',
      email: null,
      name: 'LAPTOP-3f9a2c1d',
    })
    expect(renderToStaticMarkup(createElement(WaitingLines, { lines }))).toContain(
      'Waiting for your runner LAPTOP-3f9a2c1d, which is offline.',
    )
  })
})

describe('both waits at once (AC50)', () => {
  const lines = waitingLines(
    { keys: ['AIDP-9'], one_frees: true },
    { reason: 'none_connected', email: null },
  )
  const runner = 'Waiting for your runner: none that serves this project is connected.'
  const limit = "Waiting for AIDP-9's run to finish."

  it('shows both lines', () => {
    const html = renderToStaticMarkup(createElement(WaitingLines, { lines }))
    expect(html).toBe(
      [runner, limit]
        .map((line) => `<p class="waiting-line">${line.replaceAll("'", '&#x27;')}</p>`)
        .join(''),
    )
  })

  it('announces both together, then only what changed', () => {
    expect(waitingAnnouncement([], lines)).toBe(`${runner} ${limit}`)
    expect(waitingAnnouncement([limit], lines)).toBe(runner)
    expect(waitingAnnouncement(lines, lines)).toBeNull()
  })
})
