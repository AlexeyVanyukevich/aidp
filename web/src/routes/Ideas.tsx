import { useEffect, useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Empty, Field, Notice, Textarea } from '@zellige/react'
import { api, ApiError, type IdeasRequest, type IdeasView } from '../api'
import { useAnnouncer } from '../announce'
import { newlyEnded } from '../card/approvals'
import {
  arrivals,
  ProposalCard,
  proposalHelpAnnouncement,
  settledText,
  settleProblem,
} from '../card/ProposalCard'
import { Loaded } from '../Loaded'
import { usePage } from '../page'
import type { ProposalOutcome } from '../types'

const NOTE_LIMIT = 1_000

export const noteProblem = (note: string): string | undefined =>
  note.trim().length > NOTE_LIMIT ? 'Keep the focus note to 1,000 characters.' : undefined

export const lookingText = (number: number): string => `Looking for ideas (Ideas run ${number})…`

export const endedText = (number: number, count: number): string =>
  `Ideas run ${number} proposed ${count} ${count === 1 ? 'idea' : 'ideas'}.`

export const failedText = (number: number, reason: string | null): string =>
  `Ideas run ${number} failed: ${reason ?? 'no reason was given'}.`

const inFlight = (run: IdeasRequest | undefined) =>
  run?.status === 'queued' || run?.status === 'running'

const ideasKey = (key: string) => ['ideas', key] as const

export function Ideas() {
  const { key = '' } = useParams()
  const client = useQueryClient()
  const board = useQuery({ queryKey: ['board', key], queryFn: () => api.board(key) })
  const title =
    board.data === undefined ? `Ideas for ${key}` : `Ideas for ${key} · ${board.data.project.name}`
  const heading = usePage(title, `ideas:${key}`)
  const view = useQuery({ queryKey: ideasKey(key), queryFn: () => api.ideas(key) })

  const { message, say } = useAnnouncer()
  const [problem, setProblem] = useState<{ text: string } | undefined>()
  const problemBox = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (problem) problemBox.current?.focus()
  }, [problem])

  const [note, setNote] = useState('')
  const [error, setError] = useState<string | undefined>()
  const field = useRef<HTMLTextAreaElement>(null)
  const latest = view.data?.requests[0]
  const busy = inFlight(latest)

  // The button that sent is disabled while the request runs, so the field beside it takes focus.
  const sent = useRef(false)
  useEffect(() => {
    if (!busy || !sent.current) return
    sent.current = false
    field.current?.focus()
  }, [busy])

  const show = (run: IdeasRequest) =>
    client.setQueryData<IdeasView>(ideasKey(key), (data) =>
      data === undefined
        ? data
        : { ...data, requests: [run, ...data.requests.filter((r) => r.id !== run.id)] },
    )
  const request = useMutation({
    mutationFn: (words: string) => api.requestIdeas(key, words),
    onSuccess: (run) => {
      setNote('')
      show(run)
    },
    onError: (failure) => {
      // A request already in flight is shown, which says why this one was not made.
      const running =
        failure instanceof ApiError && failure.status === 409
          ? (failure.details?.run as IdeasRequest | undefined)
          : undefined
      if (running === undefined) {
        sent.current = false
        setProblem({ text: 'That did not work. Try again.' })
      } else show(running)
    },
    onSettled: () => client.invalidateQueries({ queryKey: ideasKey(key) }),
  })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (busy || request.isPending) return
    const tooLong = noteProblem(note)
    flushSync(() => setError(tooLong))
    if (tooLong !== undefined) {
      field.current?.focus()
      return
    }
    setProblem(undefined)
    sent.current = true
    request.mutate(note.trim())
  }

  // What changed since the last look is said once: new ideas, ended helps and the request's state.
  const seenIdeas = useRef<Set<string> | undefined>(undefined)
  const seenHelps = useRef(new Map<string, string>())
  const seenRun = useRef<IdeasRequest | undefined>(undefined)
  useEffect(() => {
    const data = view.data
    if (data === undefined) return
    const fresh = arrivals(seenIdeas.current, data.ideas)
    seenIdeas.current = new Set(data.ideas.map((idea) => idea.id))
    const parts = fresh.map((idea) => `New idea: ${idea.title}.`)
    for (const help of newlyEnded(seenHelps.current, data.helps)) {
      const about = data.ideas.find((idea) => idea.id === help.subject?.proposal_id)
      const text = proposalHelpAnnouncement(help, about?.title ?? 'an idea')
      if (text !== null) parts.push(text)
    }
    const before = seenRun.current
    const run = data.requests[0]
    seenRun.current = run
    // The effect runs again with nothing changed, so an end is only the step out of flight.
    const ended = inFlight(before) && run !== undefined && run.id === before?.id && !inFlight(run)
    if (ended && run.status === 'succeeded')
      parts.push(
        endedText(run.number, data.ideas.filter((i) => i.run.number === run.number).length),
      )
    else if (ended) setProblem({ text: failedText(run.number, run.reason) })
    if (run !== undefined && inFlight(run) && (before?.id !== run.id || parts.length > 0))
      parts.push(lookingText(run.number))
    // A failure is told by the problem region, and the looking line goes with it.
    if (parts.length > 0) say(parts.join(' '))
    else if (ended) say('')
  }, [view.data, say])

  const [settling, setSettling] = useState<{ id: string; variant: ProposalOutcome } | undefined>()
  const headings = useRef(new Map<string, HTMLHeadingElement>())
  const focusAfter = useRef<string | undefined>(undefined)
  useEffect(() => {
    const id = focusAfter.current
    if (id === undefined) return
    const settled = view.data?.ideas.find((idea) => idea.id === id)
    if (settled === undefined || settled.outcome === null) return
    headings.current.get(id)?.focus()
    focusAfter.current = undefined
  }, [view.data])

  const settle = useMutation({
    mutationFn: ({ id, variant }: { id: string; variant: ProposalOutcome }) =>
      api.settleIdea(key, id, variant),
    onMutate: (vars) => {
      setProblem(undefined)
      setSettling(vars)
    },
    onSuccess: (settled) => {
      client.setQueryData<IdeasView>(ideasKey(key), (data) =>
        data === undefined
          ? data
          : { ...data, ideas: data.ideas.map((i) => (i.id === settled.id ? settled : i)) },
      )
      focusAfter.current = settled.id
      say(settledText(settled))
    },
    onError: (failure) => setProblem({ text: settleProblem(failure) }),
    onSettled: () => {
      setSettling(undefined)
      return Promise.all([
        client.invalidateQueries({ queryKey: ideasKey(key) }),
        client.invalidateQueries({ queryKey: ['board'] }),
      ])
    },
  })
  const ask = useMutation({
    mutationFn: (id: string) => api.askIdeaHelp(key, id),
    onError: () => setProblem({ text: 'The help was not asked. Try again.' }),
    onSettled: () => client.invalidateQueries({ queryKey: ideasKey(key) }),
  })

  return (
    <main className="page">
      <Link to={`/p/${key}`} aria-label={`Board of ${key}`}>
        Board
      </Link>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      <form onSubmit={submit}>
        <Field label="Focus (optional)" error={error}>
          <Textarea ref={field} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button type="submit" busy={request.isPending} disabled={busy}>
          Suggest ideas
        </Button>
      </form>
      <Notice className="announce">{message}</Notice>
      <Notice tone="danger" className="announce" ref={problemBox} tabIndex={-1}>
        {problem?.text}
      </Notice>
      <Loaded query={view} failure="The ideas could not be loaded.">
        {(data) =>
          data.requests.length === 0 ? (
            <Empty title="No ideas yet">Ask for ideas and they arrive here.</Empty>
          ) : (
            <div className="proposals-tab">
              {data.requests.map((run) => (
                <section key={run.id}>
                  <h2>Ideas run {run.number}</h2>
                  {run.note !== null && <p className="muted">Focus: {run.note}</p>}
                  {data.ideas
                    .filter((idea) => idea.run.number === run.number)
                    .map((idea) => (
                      <ProposalCard
                        key={idea.id}
                        proposal={idea}
                        level={3}
                        idea
                        helps={data.helps}
                        busyVariant={settling?.id === idea.id ? settling.variant : undefined}
                        headingRef={(node) => {
                          if (node === null) headings.current.delete(idea.id)
                          else headings.current.set(idea.id, node)
                        }}
                        onSettle={(variant) => settle.mutate({ id: idea.id, variant })}
                        onAsk={() => ask.mutate(idea.id)}
                      />
                    ))}
                </section>
              ))}
            </div>
          )
        }
      </Loaded>
    </main>
  )
}
