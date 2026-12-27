import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Badge, Button, Card, Field, Notice, Radio, RadioGroup, Textarea } from '@zellige/react'
import { api, ApiError, type MockupDetail } from '../api'
import { useAnnouncer } from '../announce'
import { newlyEnded } from '../card/approvals'
import { MockupHelpPanel } from '../card/HelpPanel'
import { PageFrame } from '../card/PageFrame'
import { Loaded } from '../Loaded'
import { usePage } from '../page'
import {
  drawingText,
  failedText,
  helpState,
  inFlight,
  kitText,
  mockupHelps,
  mockupsKey,
  roundEndedText,
  stateText,
  TEXT_LIMIT,
} from './Mockups'

export const approximatesText = (kit: string): string =>
  `Approximates ${kit}: drawn from the kit's registry entry and the session's knowledge, not from its source.`

/** One variant's page, fetched once: a saved page never changes. */
function Page({
  keyName,
  number,
  id,
  label,
}: {
  keyName: string
  number: number
  id: string
  label: string
}) {
  const page = useQuery({
    queryKey: ['mockup-page', id],
    queryFn: () => api.mockupPage(keyName, number, id),
    staleTime: Infinity,
  })
  if (page.data === undefined)
    return (
      <p className="muted">
        {page.isError ? 'The page could not be loaded.' : 'Loading the page…'}
      </p>
    )
  return <PageFrame html={page.data.html} title={label} widthLabel={`Width of ${label}`} />
}

export function Mockup() {
  const { key = '', number: raw = '' } = useParams()
  const number = Number(raw)
  const client = useQueryClient()
  const board = useQuery({ queryKey: ['board', key], queryFn: () => api.board(key) })
  const view = useQuery({ queryKey: mockupsKey(key), queryFn: () => api.mockups(key) })
  const detail = useQuery({
    queryKey: [...mockupsKey(key), number],
    queryFn: () => api.mockup(key, number),
  })
  const title = detail.data?.title ?? `Mockup ${number}`
  const heading = usePage(title, `mockup:${key}:${number}`)

  const { message, say } = useAnnouncer()
  const [problem, setProblem] = useState<{ text: string } | undefined>()
  const problemBox = useRef<HTMLDivElement>(null)
  const fail = useCallback((text: string) => setProblem({ text }), [])
  useEffect(() => {
    if (problem) problemBox.current?.focus()
  }, [problem])

  const [note, setNote] = useState('')
  const [noteError, setNoteError] = useState<string | undefined>()
  // The variant being picked shows as picked until the server has it, whatever a refresh brings.
  const [choosing, setChoosing] = useState<string | undefined>()
  const [pickError, setPickError] = useState<string | undefined>()
  const noteField = useRef<HTMLTextAreaElement>(null)
  const pickGroup = useRef<HTMLDivElement>(null)

  const data = detail.data
  // A session saves its variants before its run ends, and may save them again: they are offered
  // once the run has ended.
  const rounds = (data?.rounds ?? []).map((r) => (inFlight(r.run) ? { ...r, variants: [] } : r))
  const withVariants = rounds.filter((r) => r.variants.length > 0)
  const allVariants = rounds.flatMap((r) => r.variants.map((v) => ({ round: r.number, v })))
  const last = rounds[rounds.length - 1]
  const busy = inFlight(last?.run)
  const settled = data?.state === 'dismissed' || data?.state === 'filed'

  // What changed since the last look: a round that starts or ends.
  const seen = useRef<Map<string, string> | undefined>(undefined)
  const seenHelps = useRef(new Map<string, string>())
  useEffect(() => {
    if (data === undefined) return
    const before = seen.current
    seen.current = new Map(data.rounds.map((r) => [r.id, r.run?.status ?? '']))
    const parts: string[] = []
    for (const round of data.rounds) {
      const was = before?.get(round.id)
      if (inFlight(round.run)) {
        if (was === undefined) parts.push(drawingText(round.number, data.number))
        continue
      }
      if (was === undefined || !inFlight({ status: was })) continue
      if (round.run?.status === 'succeeded')
        parts.push(roundEndedText(round.number, data.number, round.variants.length))
      else if (round.run?.status === 'failed') {
        const n = view.data?.requests.find((x) => x.id === round.run?.id)?.number
        // oxlint-disable-next-line react/set-state-in-effect -- a round that failed arrives from the stream, an external system
        fail(
          n === undefined
            ? `Round ${round.number} failed: ${round.run.reason ?? 'no reason was given'}.`
            : failedText(n, round.run.reason),
        )
      }
    }
    if (parts.length > 0) say(parts.join(' '))
  }, [data, view.data, say, fail])
  useEffect(() => {
    if (data === undefined || view.data === undefined) return
    for (const help of newlyEnded(seenHelps.current, view.data.helps)) {
      const subject = help.subject as Record<string, string> | null
      if (subject?.mockup_id !== data.id) continue
      if (help.status === 'succeeded') say(`Suggestion for Mockup ${data.number} is ready.`)
      else fail(`No suggestion for Mockup ${data.number}: ${help.reason ?? 'the helper failed'}.`)
    }
  }, [view.data, data, say, fail])

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: mockupsKey(key) }),
      client.invalidateQueries({ queryKey: ['board'] }),
    ])

  const pick = useMutation({
    mutationFn: (id: string) => api.pickVariant(key, number, id),
    onMutate: (id) => {
      setProblem(undefined)
      setPickError(undefined)
      setChoosing(id)
      client.setQueryData<MockupDetail>([...mockupsKey(key), number], (d) =>
        d === undefined ? d : { ...d, picked_variant_id: id },
      )
    },
    onSuccess: (_r, id) => {
      const found = allVariants.find((x) => x.v.id === id)
      say(`Picked ${found?.v.label ?? 'the variant'}.`)
    },
    onError: () => setProblem({ text: 'The pick was not saved. Try again.' }),
    onSettled: async () => {
      await refresh()
      setChoosing(undefined)
    },
  })

  const round = useMutation({
    mutationFn: (words: string) => api.requestRound(key, number, words, undefined),
    onSuccess: () => {
      setNote('')
      noteField.current?.focus()
    },
    onError: (failure) =>
      setProblem({
        text:
          failure instanceof ApiError &&
          failure.status === 409 &&
          failure.details?.reason === 'no_pick'
            ? 'Pick the variant to change first.'
            : failure instanceof ApiError && failure.status === 409
              ? 'A round is still being drawn, or the mockup was settled. Its latest state is shown.'
              : 'That did not work. Try again.',
      }),
    onSettled: refresh,
  })

  const submitRound = (event: FormEvent) => {
    event.preventDefault()
    if (busy || round.isPending) return
    const text = note.trim()
    const bad =
      text.length === 0
        ? 'Say what to change.'
        : text.length > TEXT_LIMIT
          ? 'Keep the note to 4,000 characters.'
          : undefined
    flushSync(() => setNoteError(bad))
    if (bad !== undefined) {
      noteField.current?.focus()
      return
    }
    if (data?.picked_variant_id === null && withVariants.length > 0) {
      flushSync(() => setPickError('Pick the variant to change first.'))
      pickGroup.current?.focus()
      return
    }
    setProblem(undefined)
    round.mutate(text)
  }

  const settle = useMutation({
    mutationFn: (outcome: 'keep' | 'dismiss' | 'file') => api.settleMockup(key, number, outcome),
    onMutate: () => setProblem(undefined),
    onSuccess: async (done, outcome) => {
      say(
        outcome === 'keep'
          ? `Kept Mockup ${number}.`
          : outcome === 'dismiss'
            ? `Dismissed Mockup ${number}.`
            : `Filed ${done.task ?? 'a task'} from Mockup ${number}.`,
      )
      await refresh()
      heading.current?.focus()
    },
    onError: (failure) =>
      setProblem({
        text:
          failure instanceof ApiError && failure.details?.reason === 'no_pick'
            ? 'Pick a variant to file first.'
            : 'That did not work. Try again.',
      }),
  })
  const file = () => {
    if (data?.picked_variant_id === null) {
      flushSync(() => setPickError('Pick the variant to file first.'))
      pickGroup.current?.focus()
      return
    }
    settle.mutate('file')
  }

  const ask = useMutation({
    mutationFn: () => api.askMockupHelp(key, number),
    onError: () => setProblem({ text: 'The help was not asked. Try again.' }),
    onSettled: () => client.invalidateQueries({ queryKey: mockupsKey(key) }),
  })
  const filedLink = (taskKey: string) => {
    const task = board.data?.tasks.find((t) => t.key === taskKey)
    return task === undefined ? (
      <Link to={`/p/${key}`}>{taskKey}</Link>
    ) : (
      <Link to={`/p/${key}/${task.id}`}>{taskKey}</Link>
    )
  }

  const suffix = (r: number) =>
    withVariants.length > 1 || (withVariants.length === 1 && withVariants[0]?.number !== r)
      ? ` (Round ${r})`
      : ''

  return (
    <main className="page">
      <Link to={`/p/${key}/mockups`}>Mockups</Link>
      <h1 ref={heading} tabIndex={-1} style={{ overflowWrap: 'anywhere' }}>
        {title}
      </h1>
      <Notice className="announce">{message}</Notice>
      <Notice tone="danger" className="announce" ref={problemBox} tabIndex={-1}>
        {problem?.text}
      </Notice>
      <Loaded query={detail} failure="The mockup could not be loaded.">
        {(m) => {
          const help = helpState(mockupHelps(view.data?.helps ?? [], 'mockup_id', m.id))
          const recommended = (id: string): string =>
            id === 'keep' || id === 'dismiss' || id === 'file'
              ? id
              : (allVariants.find((x) => x.v.id === id)?.v.label ?? id)
          return (
            <>
              <p className="muted" style={{ overflowWrap: 'anywhere' }}>
                Mockup {m.number} · {stateText(m.state)} · {kitText(m.kit)}
              </p>
              {rounds.map((r) => {
                const approximates = r.variants.some((v) => v.approximates)
                const failed = r.run?.status === 'failed'
                return (
                  <section key={r.id} aria-labelledby={`round-${r.number}`}>
                    <h2 id={`round-${r.number}`}>Round {r.number}</h2>
                    <p className="muted" style={{ overflowWrap: 'anywhere' }}>
                      {r.number === 1 ? `Brief: ${m.brief}` : `Change: ${r.note ?? ''}`}
                    </p>
                    {inFlight(r.run) && (
                      <p className="muted">
                        The session is drawing. Its variants appear here when the run ends.
                      </p>
                    )}
                    {failed && (
                      <p>
                        <Badge tone="danger">Failed</Badge> {r.run?.reason ?? 'no reason was given'}
                        {withVariants.length === 0 &&
                          ' No variants were saved. The next round redraws from the brief and your note.'}
                      </p>
                    )}
                    {approximates && <Notice>{approximatesText(kitText(m.kit))}</Notice>}
                    {r.variants.length > 0 && (
                      <div
                        style={{
                          display: 'grid',
                          gap: 'var(--zl-space-3, 12px)',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))',
                        }}
                      >
                        {r.variants.map((v) => (
                          <Card key={v.id} className={v.id === m.picked_variant_id ? 'picked' : ''}>
                            <h3 style={{ overflowWrap: 'anywhere' }}>
                              {v.label}{' '}
                              {v.id === m.picked_variant_id && <Badge tone="success">Picked</Badge>}
                            </h3>
                            <Page keyName={key} number={m.number} id={v.id} label={v.label} />
                            <ul aria-label={`States of ${v.label}`}>
                              {v.states.map((s) => (
                                <li key={s}>{s}</li>
                              ))}
                            </ul>
                            {v.kit_gaps.length > 0 && (
                              <ul aria-label={`Kit gaps of ${v.label}`}>
                                {v.kit_gaps.map((g) => (
                                  <li key={g}>{g}</li>
                                ))}
                              </ul>
                            )}
                          </Card>
                        ))}
                      </div>
                    )}
                  </section>
                )
              })}
              {m.state === 'filed' && (
                <Card>
                  <p>
                    <Badge tone="success">Filed</Badge> as{' '}
                    {m.filed_task === null ? 'a task' : filedLink(m.filed_task)}.
                  </p>
                  <p className="muted">Its spec run starts from this page.</p>
                </Card>
              )}
              {m.state === 'dismissed' && (
                <p>
                  <Badge>Dismissed</Badge>
                </p>
              )}
              {!settled && (
                <>
                  {withVariants.length > 0 && (
                    <RadioGroup
                      ref={pickGroup}
                      tabIndex={-1}
                      label="Picked variant"
                      error={pickError}
                      value={choosing ?? m.picked_variant_id}
                      onChange={(id: string) => pick.mutate(id)}
                    >
                      {allVariants.map((x) => (
                        <Radio key={x.v.id} value={x.v.id}>
                          {`${x.v.label}${suffix(x.round)}`}
                        </Radio>
                      ))}
                    </RadioGroup>
                  )}
                  <Card>
                    <section aria-labelledby="change-heading">
                      <h2 id="change-heading">Change it</h2>
                      <form onSubmit={submitRound}>
                        <Field label="What should change?" error={noteError}>
                          <Textarea
                            ref={noteField}
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                          />
                        </Field>
                        <Button
                          type="submit"
                          variant="primary"
                          busy={round.isPending}
                          disabled={busy}
                        >
                          Draw another round
                        </Button>
                        {withVariants.length === 0 && (
                          <>
                            {' '}
                            <Button
                              type="button"
                              variant="danger"
                              onClick={() => settle.mutate('dismiss')}
                            >
                              Dismiss
                            </Button>
                          </>
                        )}
                      </form>
                    </section>
                  </Card>
                  {withVariants.length > 0 && (
                    <Card>
                      <section aria-labelledby="settle-heading">
                        <h2 id="settle-heading">Settle</h2>
                        <Button type="button" onClick={() => settle.mutate('keep')}>
                          Keep
                        </Button>{' '}
                        <Button
                          type="button"
                          variant="danger"
                          onClick={() => settle.mutate('dismiss')}
                        >
                          Dismiss
                        </Button>{' '}
                        <Button type="button" variant="primary" onClick={file}>
                          {`File in ${key}`}
                        </Button>{' '}
                        <Button
                          type="button"
                          variant="quiet"
                          disabled={help.busy || ask.isPending || last?.run?.status !== 'succeeded'}
                          onClick={() => ask.mutate()}
                        >
                          Suggest how to settle
                        </Button>
                        <MockupHelpPanel
                          subject={`Mockup ${m.number}`}
                          level={3}
                          failure={help.failure}
                          suggestion={
                            help.result === undefined
                              ? undefined
                              : {
                                  recommended: recommended(help.result.variant),
                                  reasoning: help.result.reasoning,
                                  unsure: help.result.unsure,
                                }
                          }
                        />
                      </section>
                    </Card>
                  )}
                </>
              )}
            </>
          )
        }}
      </Loaded>
    </main>
  )
}
