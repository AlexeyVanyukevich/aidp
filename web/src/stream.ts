import { useEffect } from 'react'
import type { QueryClient, QueryKey } from '@tanstack/react-query'

export type BoardMessage =
  | { topic: 'task.updated'; taskId: string }
  | { topic: 'run.event'; runId: string; taskId: string }
  | { topic: 'approval.requested'; taskId: string }
  | { topic: 'approval.answered'; taskId: string }
  | { topic: 'help.updated'; taskId: string }
  | { topic: 'ideas.updated'; key: string }
  | { topic: 'mockups.updated'; key: string }
  | { topic: 'project.updated'; key: string }
  | { topic: 'resync' }

/** The query key of a project's test-command list. */
export const testCommandsKey = (key: string): QueryKey => ['test-commands', key]

/** What a message from the server makes stale. Prefix keys refresh every query under them. */
export function keysFor(message: BoardMessage): QueryKey[] {
  if (message.topic === 'task.updated')
    return [
      ['board'],
      ['task', message.taskId],
      ['specs', message.taskId],
      ['runs', message.taskId],
      // A cancel withdraws a question and the sweeper expires one; both send only this.
      ['approvals', message.taskId],
      ['approvals', 'open'],
    ]
  // The server's connection to the database came back; whatever it missed meanwhile is unknown.
  if (message.topic === 'resync') return [[]]
  if (message.topic === 'project.updated') return [['projects'], testCommandsKey(message.key)]
  // A project's request, idea or idea's help changed: its Ideas page reads all three at once.
  if (message.topic === 'ideas.updated') return [['ideas', message.key]]
  // A project's kit request, mockup, round, pick or mockup help changed: both Mockups pages read it.
  if (message.topic === 'mockups.updated') return [['mockups', message.key]]
  // A help's result arrives: the question shows it, and the Help phase is in runs and costs.
  if (message.topic === 'help.updated')
    return [
      ['helps', message.taskId],
      ['runs', message.taskId],
      ['costs', message.taskId],
    ]
  if (message.topic === 'approval.requested' || message.topic === 'approval.answered')
    return [
      ['approvals', message.taskId],
      ['approvals', 'open'],
      ['task', message.taskId],
      ['board'],
    ]
  // A spec run's save arrives as a run event: the Spec tab shows each version it saves.
  return [
    ['board'],
    ['runs', message.taskId],
    ['costs', message.taskId],
    ['events', message.runId],
    ['specs', message.taskId],
    // save_prototype follows save_spec: the page asked for in between must be asked again.
    ['prototype'],
  ]
}

export function useBoardStream(client: QueryClient): void {
  useEffect(() => {
    const source = new EventSource('/api/stream')
    const handle = (event: MessageEvent<string>) => {
      for (const queryKey of keysFor(JSON.parse(event.data) as BoardMessage))
        void client.invalidateQueries({ queryKey })
    }
    for (const topic of [
      'task.updated',
      'run.event',
      'approval.requested',
      'approval.answered',
      'help.updated',
      'ideas.updated',
      'mockups.updated',
      'project.updated',
      'resync',
    ])
      source.addEventListener(topic, handle)
    return () => source.close()
  }, [client])
}
