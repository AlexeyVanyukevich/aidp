import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Notice,
  Radio,
  RadioGroup,
  Textarea,
} from '@zellige/react'
import {
  api,
  ApiError,
  type KitChoice,
  type KitSuggestion,
  type MockupKit,
  type MockupRun,
  type MockupState,
  type MockupsView,
} from '../api'
import { useAnnouncer } from '../announce'
import { newlyEnded } from '../card/approvals'
import { MockupHelpPanel } from '../card/HelpPanel'
import { Loaded } from '../Loaded'
import { usePage } from '../page'
import type { HelpView } from '../types'

export const NOTE_LIMIT = 1_000
export const TEXT_LIMIT = 4_000

export const kitText = (kit: MockupKit | null): string =>
  kit === null
    ? 'the session finds the kit'
    : kit.kind === 'plain'
      ? 'plain HTML'
      : `${kit.name}${kit.version === null ? '' : ` ${kit.version}`}`

export const suggestionText = (s: Pick<KitSuggestion, 'name' | 'version'>): string =>
  `${s.name}${s.version === null ? '' : ` ${s.version}`}`

export const stateText = (state: MockupState): string =>
  `${state.slice(0, 1).toUpperCase()}${state.slice(1)}`

export const stateTone = (state: MockupState) =>
  state === 'open' ? 'accent' : state === 'kept' || state === 'filed' ? 'success' : 'neutral'

export const inFlight = (run: { status: string } | undefined | null) =>
  run?.status === 'queued' || run?.status === 'running'

export const lookingText = (number: number): string => `Looking for kits (Request ${number})…`
export const drawingText = (round: number, mockup: number): string =>
  `Drawing Round ${round} of Mockup ${mockup}…`
export const kitsEndedText = (number: number, count: number): string =>
  `Kit request ${number} proposed ${count} ${count === 1 ? 'kit' : 'kits'}.`
export const roundEndedText = (round: number, mockup: number, count: number): string =>
  `Round ${round} of Mockup ${mockup} has ${count} ${count === 1 ? 'variant' : 'variants'}.`
export const failedText = (number: number, reason: string | null): string =>
  `Mockup run ${number} failed: ${reason ?? 'no reason was given'}.`

export const mockupsKey = (key: string) => ['mockups', key] as const

/** The helps of one subject, newest first: the mockup's or the kits run's. */
export function mockupHelps(
  helps: HelpView[],
  field: 'mockup_id' | 'kits_run',
  value: string | undefined,
): HelpView[] {
  if (value === undefined) return []
  return helps
    .filter((help) => (help.subject as Record<string, string> | null)?.[field] === value)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
}

/** What the newest help of a subject shows: busy, its latest result and its failure. */
export function helpState(mine: HelpView[]) {
  const latest = mine[0]
  const done = mine.find((help) => help.status === 'succeeded')
  const result =
    done?.result?.mode === 'advise'
      ? (done.result as unknown as { variant: string; reasoning: string; unsure: string })
      : undefined
  return {
    busy: latest?.status === 'queued' || latest?.status === 'running',
    result,
    failure: latest?.status === 'failed' ? (latest.reason ?? 'the helper failed') : undefined,
  }
}

type Choice = string

export function Mockups() {
  const { key = '' } = useParams()
  const client = useQueryClient()
  const navigate = useNavigate()
  const board = useQuery({ queryKey: ['board', key], queryFn: () => api.board(key) })
  const title =
    board.data === undefined
      ? `Mockups for ${key}`
      : `Mockups for ${key} · ${board.data.project.name}`
  const heading = usePage(title, `mockups:${key}`)
  const view = useQuery({ queryKey: mockupsKey(key), queryFn: () => api.mockups(key) })

  const { message, say } = useAnnouncer()
  const [problem, setProblem] = useState<{ text: string } | undefined>()
  const problemBox = useRef<HTMLDivElement>(null)
  const fail = useCallback((text: string) => setProblem({ text }), [])
  useEffect(() => {
    if (problem) problemBox.current?.focus()
  }, [problem])

  const latest = view.data?.requests[0]
  const busy = inFlight(latest)

  const [note, setNote] = useState('')
  const [noteError, setNoteError] = useState<string | undefined>()
  const noteField = useRef<HTMLInputElement>(null)
  const [brief, setBrief] = useState('')
  const [briefError, setBriefError] = useState<string | undefined>()
  const briefField = useRef<HTMLTextAreaElement>(null)
  const [picked, setPicked] = useState<Choice | undefined>()

  const show = (run: MockupRun) =>
    client.setQueryData<MockupsView>(mockupsKey(key), (data) =>
      data === undefined
        ? data
        : { ...data, requests: [run, ...data.requests.filter((r) => r.id !== run.id)] },
    )
  const runOfConflict = (failure: unknown): MockupRun | undefined =>
    failure instanceof ApiError && failure.status === 409
      ? (failure.details?.run as MockupRun | undefined)
      : undefined

  const kits = useMutation({
    mutationFn: (words: string) => api.requestKits(key, words),
    onSuccess: (run) => {
      setNote('')
      show(run)
    },
    onError: (failure) => {
      const running = runOfConflict(failure)
      if (running === undefined) setProblem({ text: 'That did not work. Try again.' })
      else show(running)
    },
    onSettled: () => client.invalidateQueries({ queryKey: mockupsKey(key) }),
  })
  const setKit = useMutation({
    mutationFn: (choice: KitChoice) => api.setMockupKit(key, choice),
    onMutate: () => setProblem(undefined),
    onError: () => setProblem({ text: 'The kit was not chosen. Try again.' }),
    onSettled: () => client.invalidateQueries({ queryKey: mockupsKey(key) }),
  })
  const create = useMutation({
    mutationFn: (vars: { brief: string; kit: KitChoice | undefined }) =>
      api.createMockup(key, vars.brief, vars.kit),
    onSuccess: (made) => {
      void client.invalidateQueries({ queryKey: mockupsKey(key) })
      void navigate(`/p/${key}/mockups/${made.mockup.number}`)
    },
    onError: (failure) => {
      const running = runOfConflict(failure)
      if (running !== undefined) {
        show(running)
        setProblem({ text: 'Another request is still running. Try again when it ends.' })
      } else setProblem({ text: 'That did not work. Try again.' })
    },
  })

  const submitKits = (event: FormEvent) => {
    event.preventDefault()
    if (busy || kits.isPending) return
    const tooLong = note.trim().length > NOTE_LIMIT
    flushSync(() => setNoteError(tooLong ? 'Keep the focus note to 1,000 characters.' : undefined))
    if (tooLong) {
      noteField.current?.focus()
      return
    }
    setProblem(undefined)
    kits.mutate(note.trim())
  }

  const suggestions = view.data?.suggestions ?? []
  const remembered = view.data?.kit ?? null
  const defaultChoice: Choice = remembered !== null ? 'project' : 'auto'
  const choice: Choice =
    picked === undefined ||
    (picked === 'project' && remembered === null) ||
    (picked.startsWith('s:') && !suggestions.some((s) => `s:${s.id}` === picked))
      ? defaultChoice
      : picked
  const kitOf = (): KitChoice | undefined =>
    choice === 'project'
      ? undefined
      : choice === 'plain'
        ? { choice: 'plain' }
        : choice === 'auto'
          ? { choice: 'auto' }
          : { choice: 'suggestion', suggestion_id: choice.slice(2) }

  const submitMockup = (event: FormEvent) => {
    event.preventDefault()
    if (busy || create.isPending) return
    const text = brief.trim()
    const bad =
      text.length === 0
        ? 'Say what the mockup should show.'
        : text.length > TEXT_LIMIT
          ? 'Keep the brief to 4,000 characters.'
          : undefined
    flushSync(() => setBriefError(bad))
    if (bad !== undefined) {
      briefField.current?.focus()
      return
    }
    setProblem(undefined)
    create.mutate({ brief: text, kit: kitOf() })
  }

  // What changed since the last look is said once: a request that starts or ends, and a help.
  const seenRuns = useRef<Map<string, string> | undefined>(undefined)
  const seenHelps = useRef(new Map<string, string>())
  useEffect(() => {
    const data = view.data
    if (data === undefined) return
    const parts: string[] = []
    const before = seenRuns.current
    seenRuns.current = new Map(data.requests.map((r) => [r.id, r.status]))
    for (const run of data.requests) {
      const was = before?.get(run.id)
      if (inFlight(run)) {
        if (was === undefined)
          parts.push(
            run.request === 'kits'
              ? lookingText(run.number)
              : drawingText(run.round ?? 1, run.mockup_number ?? 0),
          )
        continue
      }
      // An end is the step out of flight; a run seen only ended is not said again.
      if (was === undefined || !inFlight({ status: was })) continue
      if (run.status === 'succeeded' && run.request === 'kits')
        parts.push(
          kitsEndedText(
            run.number,
            data.suggestions.filter((s) => s.run_number === run.number).length,
          ),
        )
      else if (run.status === 'failed')
        // oxlint-disable-next-line react/set-state-in-effect -- a run that failed arrives from the stream, an external system
        fail(failedText(run.number, run.reason))
    }
    for (const help of newlyEnded(seenHelps.current, data.helps)) {
      const subject = help.subject as Record<string, string> | null
      if (subject?.kits_run === undefined) continue
      if (help.status === 'succeeded') parts.push('Suggestion for kits is ready.')
      else fail(`No suggestion for kits: ${help.reason ?? 'the helper failed'}.`)
    }
    if (parts.length > 0) say(parts.join(' '))
  }, [view.data, say, fail])

  const askKits = useMutation({
    mutationFn: (runNumber: number) => api.askKitsHelp(key, runNumber),
    onError: () => setProblem({ text: 'The help was not asked. Try again.' }),
    onSettled: () => client.invalidateQueries({ queryKey: mockupsKey(key) }),
  })

  const kitsRun = suggestions[0]?.run_number
  const allKitHelps = (view.data?.helps ?? [])
    .filter((help) => (help.subject as Record<string, string> | null)?.kits_run !== undefined)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
  const kitHelp = helpState(allKitHelps)
  const recommendedKit = (id: string): string =>
    id === 'plain'
      ? 'plain HTML'
      : (() => {
          const found = suggestions.find((s) => s.id === id)
          return found === undefined ? id : suggestionText(found)
        })()

  return (
    <main className="page">
      <Link to={`/p/${key}`} aria-label={`Board of ${key}`}>
        Board
      </Link>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      <Notice className="announce">{message}</Notice>
      <Notice tone="danger" className="announce" ref={problemBox} tabIndex={-1}>
        {problem?.text}
      </Notice>
      <Loaded query={view} failure="The mockups could not be loaded.">
        {(data) => (
          <>
            <Card>
              <section aria-labelledby="kit-heading">
                <h2 id="kit-heading">Kit</h2>
                {remembered === null ? (
                  <p>
                    No kit chosen. The session looks for a kit in the project and its linked
                    projects; for a project with no code it draws plain HTML.
                  </p>
                ) : (
                  <p>
                    Mockups are drawn in <strong>{kitText(remembered)}</strong>
                    {remembered.kind === 'kit' && remembered.source === 'linked' && (
                      <>
                        {' '}
                        <Badge tone="accent">Linked project</Badge>
                      </>
                    )}
                    {remembered.kind === 'kit' && remembered.source === 'suggested' && (
                      <>
                        {' '}
                        <Badge tone="warning">Suggested kit</Badge>
                      </>
                    )}
                  </p>
                )}
                <p className="muted">
                  Versions and deprecations come from each registry, never from memory. Choosing a
                  kit changes nothing in the project: the filed task’s spec and build add it.
                </p>
                <form onSubmit={submitKits}>
                  <Field label="Focus (optional)" hint="Up to 1,000 characters." error={noteError}>
                    <Input ref={noteField} value={note} onChange={(e) => setNote(e.target.value)} />
                  </Field>
                  <Button type="submit" busy={kits.isPending} disabled={busy}>
                    Suggest kits
                  </Button>
                </form>
                {data.suggestions.length > 0 && (
                  <ul className="plain-list" style={{ listStyle: 'none', padding: 0 }}>
                    {data.suggestions.map((s) => (
                      <li key={s.id}>
                        <Card>
                          <h3>
                            {suggestionText(s)}{' '}
                            {s.registry !== null && <Badge tone="accent">{s.registry}</Badge>}{' '}
                            {s.deprecated === 'yes' && <Badge tone="danger">Deprecated</Badge>}
                          </h3>
                          <p>{s.reason}</p>
                          {s.deprecated === 'yes' && s.deprecation_message !== null && (
                            <p className="muted">Registry: {s.deprecation_message}</p>
                          )}
                          <p className="muted">Cost to adopt: {s.adoption_cost}</p>
                          <Button
                            type="button"
                            onClick={() =>
                              setKit.mutate({ choice: 'suggestion', suggestion_id: s.id })
                            }
                          >
                            Use {s.name}
                          </Button>
                        </Card>
                      </li>
                    ))}
                  </ul>
                )}
                {data.suggestions.length > 0 && (
                  <Button
                    type="button"
                    variant="quiet"
                    disabled={kitHelp.busy || askKits.isPending}
                    onClick={() => kitsRun !== undefined && askKits.mutate(kitsRun)}
                  >
                    Suggest how to choose
                  </Button>
                )}{' '}
                <Button type="button" onClick={() => setKit.mutate({ choice: 'plain' })}>
                  Use plain HTML
                </Button>{' '}
                <Button type="button" onClick={() => setKit.mutate({ choice: 'auto' })}>
                  Let the session find the kit
                </Button>
                <MockupHelpPanel
                  subject="kits"
                  level={3}
                  failure={kitHelp.failure}
                  suggestion={
                    kitHelp.result === undefined
                      ? undefined
                      : {
                          recommended: recommendedKit(kitHelp.result.variant),
                          reasoning: kitHelp.result.reasoning,
                          unsure: kitHelp.result.unsure,
                        }
                  }
                />
              </section>
            </Card>
            <Card>
              <section aria-labelledby="new-heading">
                <h2 id="new-heading">New mockup</h2>
                <form onSubmit={submitMockup}>
                  <Field
                    label="What should the mockup show?"
                    hint="Up to 4,000 characters."
                    error={briefError}
                  >
                    <Textarea
                      ref={briefField}
                      value={brief}
                      onChange={(e) => setBrief(e.target.value)}
                    />
                  </Field>
                  <RadioGroup
                    label="Kit for this mockup"
                    value={choice}
                    onChange={(next: string) => setPicked(next)}
                  >
                    {remembered !== null && (
                      <Radio value="project">{`Use the project's choice (${kitText(remembered)})`}</Radio>
                    )}
                    <Radio value="plain">Plain HTML</Radio>
                    <Radio value="auto">Let the session find the kit</Radio>
                    {data.suggestions.map((s) => (
                      <Radio key={s.id} value={`s:${s.id}`}>
                        {`${suggestionText(s)} (suggested${s.deprecated === 'yes' ? ', deprecated' : ''})`}
                      </Radio>
                    ))}
                  </RadioGroup>
                  <Button type="submit" busy={create.isPending} disabled={busy}>
                    Draw mockup
                  </Button>
                </form>
              </section>
            </Card>
            <section aria-labelledby="list-heading">
              <h2 id="list-heading">Mockups</h2>
              {data.mockups.length === 0 ? (
                <Card>
                  <p>
                    <strong>No mockups yet</strong>
                  </p>
                  <p className="muted">Describe a screen and its variants arrive here.</p>
                </Card>
              ) : (
                <ul style={{ listStyle: 'none', padding: 0 }}>
                  {data.mockups.map((m) => (
                    <li key={m.number}>
                      <Card>
                        <h3 style={{ overflowWrap: 'anywhere' }}>
                          <Link to={`/p/${key}/mockups/${m.number}`}>{m.title}</Link>
                        </h3>
                        <p>
                          <Badge tone={stateTone(m.state)}>{stateText(m.state)}</Badge>{' '}
                          <span className="muted" style={{ overflowWrap: 'anywhere' }}>
                            Mockup {m.number} · {kitText(m.kit)} · Round{' '}
                            {m.latest_round?.number ?? 1}
                          </span>
                        </p>
                      </Card>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </Loaded>
    </main>
  )
}
