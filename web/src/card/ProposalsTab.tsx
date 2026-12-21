import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Empty } from '@zellige/react'
import { api } from '../api'
import { Loaded } from '../Loaded'
import type { ProposalOutcome, ProposalView, TaskView } from '../types'
import { ProposalCard, settledText, settleProblem } from './ProposalCard'

export { arrivals, proposalHelpAnnouncement } from './ProposalCard'

/** The query key of a task's proposals: under `runs`, which every run event refreshes. */
export const proposalsKey = (taskId: string) => ['runs', taskId, 'proposals'] as const

const runName = (run: ProposalView['run']) =>
  run.kind === 'spec' ? `Draft ${run.number}` : `Run ${run.number}`

/**
 * The card's proposals, newest run first. Settling removes the buttons that did it, so focus
 * moves to the proposal's heading, and the card's status region says what happened.
 */
export function ProposalsTab({
  task,
  onSettled,
  onProblem,
}: {
  task: TaskView
  onSettled: (message: string) => void
  onProblem: (text: string) => void
}) {
  const client = useQueryClient()
  const proposals = useQuery({
    queryKey: proposalsKey(task.id),
    queryFn: () => api.proposals(task.id),
  })
  const helps = useQuery({ queryKey: ['helps', task.id], queryFn: () => api.helps(task.id) })
  const [settling, setSettling] = useState<{ id: string; variant: ProposalOutcome } | undefined>()
  const headings = useRef(new Map<string, HTMLHeadingElement>())
  const focusAfter = useRef<string | undefined>(undefined)

  useEffect(() => {
    const id = focusAfter.current
    if (id === undefined) return
    const settled = proposals.data?.find((p) => p.id === id)
    if (settled === undefined || settled.outcome === null) return
    headings.current.get(id)?.focus()
    focusAfter.current = undefined
  }, [proposals.data])

  const settle = useMutation({
    mutationFn: ({ id, variant }: { id: string; variant: ProposalOutcome }) =>
      api.settleProposal(task.id, id, variant),
    onMutate: (vars) => setSettling(vars),
    onSuccess: (proposal) => {
      client.setQueryData<ProposalView[]>(proposalsKey(task.id), (list) =>
        list?.map((p) => (p.id === proposal.id ? proposal : p)),
      )
      focusAfter.current = proposal.id
      onSettled(settledText(proposal))
    },
    onError: (error) => onProblem(settleProblem(error)),
    onSettled: () => {
      setSettling(undefined)
      return Promise.all([
        client.invalidateQueries({ queryKey: proposalsKey(task.id) }),
        client.invalidateQueries({ queryKey: ['task', task.id] }),
        client.invalidateQueries({ queryKey: ['board'] }),
        client.invalidateQueries({ queryKey: ['helps', task.id] }),
      ])
    },
  })
  const ask = useMutation({
    mutationFn: (id: string) => api.askProposalHelp(task.id, id),
    onError: () => onProblem('The help was not asked. Try again.'),
    onSettled: () => client.invalidateQueries({ queryKey: ['helps', task.id] }),
  })

  return (
    <Loaded query={proposals} failure="The proposals could not be loaded.">
      {(list) => {
        if (list.length === 0)
          return (
            <Empty title="No proposals">
              The agents of this task’s runs have proposed no tasks.
            </Empty>
          )
        const runs: { name: string; items: ProposalView[] }[] = []
        for (const proposal of list) {
          const name = runName(proposal.run)
          const last = runs.at(-1)
          if (last?.name === name) last.items.push(proposal)
          else runs.push({ name, items: [proposal] })
        }
        return (
          <div className="proposals-tab">
            {runs.map((run) => (
              <section key={run.name}>
                <h3>{run.name}</h3>
                {run.items.map((proposal) => (
                  <ProposalCard
                    key={proposal.id}
                    proposal={proposal}
                    level={4}
                    helps={helps.data ?? []}
                    busyVariant={settling?.id === proposal.id ? settling.variant : undefined}
                    headingRef={(node) => {
                      if (node === null) headings.current.delete(proposal.id)
                      else headings.current.set(proposal.id, node)
                    }}
                    onSettle={(variant) => settle.mutate({ id: proposal.id, variant })}
                    onAsk={() => ask.mutate(proposal.id)}
                  />
                ))}
              </section>
            ))}
          </div>
        )
      }}
    </Loaded>
  )
}
