import { createElement, Fragment } from 'react'
import type { RunnerWait, WaitingFor } from '../types'

/** The card's line while its queued run waits for other runs of the same project. */
export function waitingLine(waiting: WaitingFor | null): string | null {
  if (waiting === null) return null
  const [first] = waiting.keys
  if (waiting.keys.length === 1) return `Waiting for ${first}'s run to finish.`
  const keys = waiting.keys.join(', ')
  return waiting.one_frees
    ? `Waiting for one of these runs to finish: ${keys}.`
    : `Waiting for runs to finish: ${keys}.`
}

/** The card's line while its queued work has no connected runner that may take it. */
export function runnerWaitLine(wait: RunnerWait | null): string | null {
  if (wait === null) return null
  if (wait.reason === 'no_starter')
    return 'No runner can take this run: no signed-in person started it. Cancel it and start it again.'
  // A null email is the viewer's own work.
  const whose = wait.email === null ? 'your' : `${wait.email}'s`
  return wait.reason === 'none_connected'
    ? `Waiting for ${whose} runner: none that serves this project is connected.`
    : `Waiting for ${whose} runner ${wait.name}, which is offline.`
}

/** The card's waiting lines, the runner's first; both apply at once. */
export function waitingLines(waiting: WaitingFor | null, runner: RunnerWait | null): string[] {
  return [runnerWaitLine(runner), waitingLine(waiting)].filter((line) => line !== null)
}

/** What to announce when the lines go from `before` to `now`: the new ones, in one message. */
export function waitingAnnouncement(before: string[], now: string[]): string | null {
  const fresh = now.filter((line) => !before.includes(line))
  return fresh.length === 0 ? null : fresh.join(' ')
}

export function WaitingLines({ lines }: { lines: string[] }) {
  return createElement(
    Fragment,
    null,
    lines.map((line) => createElement('p', { key: line, className: 'waiting-line' }, line)),
  )
}
