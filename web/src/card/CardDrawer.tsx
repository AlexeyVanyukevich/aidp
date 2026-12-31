import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Dialog,
  Field,
  Notice,
  Radio,
  RadioGroup,
  Select,
  Tabs,
  Textarea,
} from '@zellige/react'
import { api, ApiError } from '../api'
import { useAnnouncer } from '../announce'
import { FailureLine, failureAnnouncement } from './FailureLine'
import { waitingAnnouncement, WaitingLines, waitingLines } from './waiting'
import { columns, LABELS, stepPatch } from '../board/columns'
import { isConflict } from '../errors'
import { Loaded } from '../Loaded'
import { useDocumentTitle } from '../page'
import { testCommandsKey } from '../stream'
import type { ApprovalView, Block, HelpMode, HelpView, TaskState, TaskView } from '../types'
import { ApprovalsTab } from './ApprovalsTab'
import {
  decisionAnnouncement,
  decisionHelp,
  defaultRerunPicks,
  fillRerunNote,
  noFindingFits,
  noteLimitProblem,
  withFit,
  type NoteFit,
  latestPrReview,
  goneResults,
  helpAnnouncement,
  NO_HELP,
  newlyEnded,
  type PrReviewResult,
  type RerunPick,
} from './approvals'
import {
  actionsFor,
  allowedText,
  allowFilesOffered,
  allowRefusal,
  blockParts,
  offersOutput,
  sleptText,
  decisionsFor,
  filesOf,
  initialTab,
  stateAnnouncement,
  withSuggestedFiles,
} from './blocks'
import { AllowFilesForm } from './AllowFilesForm'
import { decisionMode, decisionRenderers, HelpButtons, HelpResults } from './HelpPanel'
import { CostTab } from './CostTab'
import { PlanTab } from './PlanTab'
import { StartCommands } from './StartCommands'
import { PlatformsChoice, PlatformWarning } from './PlatformsChoice'
import { arrivals, proposalHelpAnnouncement, proposalsKey, ProposalsTab } from './ProposalsTab'
import { PrTab } from './PrTab'
import { SpecTab } from './SpecTab'
import { testCommandLine } from './testCommandLine'
import { TimelineTab } from './TimelineTab'
import './card.css'

type Patch = { position: number } | { state: 'done' }

/** A blocked card's reason: the paragraph, Claude Code's message or the command's output under it. */
export function BlockReason({ block }: { block: Block }) {
  const { paragraph, message } = blockParts(block)
  const slept = sleptText(block)
  return (
    <>
      <p>{paragraph}</p>
      {slept !== null && <p className="block-slept">{slept}</p>}
      {message !== null && <pre className="block-message">{message}</pre>}
      {offersOutput(block) && (
        <details>
          <summary>Command output</summary>
          <pre>{block.output}</pre>
        </details>
      )}
    </>
  )
}

export function CardDrawer() {
  const { key = '', taskId = '' } = useParams()
  const navigate = useNavigate()
  const client = useQueryClient()
  const task = useQuery({ queryKey: ['task', taskId], queryFn: () => api.task(taskId) })
  const board = useQuery({ queryKey: ['board', key], queryFn: () => api.board(key) })
  const [tab, setTab] = useState('spec')
  // Edit on the Spec tab and Go to Approvals cross tabs: the Spec tab opens its editor, or focus
  // goes to the Approvals tab, once the tab they name is showing.
  const [editOnSpec, setEditOnSpec] = useState(false)
  const focusApprovals = useRef(false)
  const tabs = useRef<HTMLDivElement>(null)
  const { message, setMessage, announce: announceAgain } = useAnnouncer()
  const [problem, setProblem] = useState<{ text: string } | undefined>()
  const stateLine = useRef<HTMLParagraphElement>(null)
  const problemBox = useRef<HTMLDivElement>(null)
  useDocumentTitle(task.data ? `${task.data.key} ${task.data.title}` : undefined)

  // A help that ends is announced here, whichever tab is showing: the status region is the
  // card's, and a result arrives without navigation.
  const waiting = task.data?.state === 'needs_approval' || task.data?.state === 'blocked'
  const proposals = useQuery({
    queryKey: proposalsKey(taskId),
    queryFn: () => api.proposals(taskId),
  })
  const openProposals = (proposals.data ?? []).filter((p) => p.outcome === null).length
  const offeredDecisions =
    task.data === undefined
      ? []
      : decisionsFor(
          task.data.state,
          task.data.block,
          openProposals,
          task.data.has_pull_request,
          task.data.continuing_pr,
        )
  // A proposal that arrives while the card is open is announced once; the first load is not.
  const seenProposals = useRef<Set<string> | undefined>(undefined)
  useEffect(() => {
    if (proposals.data === undefined) return
    const fresh = arrivals(seenProposals.current, proposals.data)
    seenProposals.current = new Set(proposals.data.map((p) => p.id))
    if (fresh.length > 0) setMessage(fresh.map((p) => `New proposal: ${p.title}.`).join(' '))
  }, [proposals.data, setMessage])
  // A waiting line is announced when it appears or changes while the card is open.
  const lines = waitingLines(task.data?.waiting_for ?? null, task.data?.runner_wait ?? null)
  const seenWaiting = useRef<string[] | undefined>(undefined)
  useEffect(() => {
    if (task.data === undefined) return
    const before = seenWaiting.current
    seenWaiting.current = lines
    if (before === undefined) return
    const text = waitingAnnouncement(before, lines)
    // Emptied first: a line that went and came back reads the same as the one still in the region.
    if (text !== null) announceAgain(text)
  }, [task.data, lines, announceAgain])
  const helps = useQuery({
    queryKey: ['helps', taskId],
    queryFn: () => api.helps(taskId),
    enabled: waiting || offeredDecisions.length > 0,
  })
  const seenHelps = useRef(new Map<string, string>())
  const lastHelps = useRef<{ helps: HelpView[]; state: TaskState } | undefined>(undefined)
  useEffect(() => {
    if (helps.data === undefined || task.data === undefined) return
    const state = task.data.state
    const before = lastHelps.current
    lastHelps.current = { helps: helps.data, state }
    const ended = newlyEnded(seenHelps.current, helps.data)
    const approvals = client.getQueryData<ApprovalView[]>(['approvals', taskId])
    const questions = ended
      .filter((help) => help.decision === 'question')
      .map((help) =>
        helpAnnouncement(
          help,
          approvals?.find((a) => a.id === help.approval_id),
        ),
      )
      .join('. ')
    const decisions = ended
      .filter((help) => help.decision !== 'question' && help.decision !== 'proposal')
      .map((help) => decisionAnnouncement(help))
      .filter((text) => text !== null)
    const proposalHelps = ended
      .filter((help) => help.decision === 'proposal')
      .map((help) =>
        proposalHelpAnnouncement(
          help,
          proposals.data?.find((p) => p.id === help.subject?.proposal_id)?.title ?? 'a proposal',
        ),
      )
      .filter((text) => text !== null)
    const notProposal = (list: HelpView[]) => list.filter((help) => help.decision !== 'proposal')
    const gone =
      before === undefined
        ? []
        : goneResults(notProposal(before.helps), notProposal(helps.data), before.state !== state)
    const text = [questions, ...decisions, ...proposalHelps, ...gone]
      .filter((part) => part !== '')
      .join(' ')
    if (text !== '') setMessage(text)
  }, [helps.data, task.data, client, taskId, proposals.data, setMessage])

  // A card waiting on a question opens on it, once, when it first loads.
  const opened = useRef(false)
  useEffect(() => {
    if (task.data === undefined || opened.current) return
    opened.current = true
    setTab(initialTab(task.data))
  }, [task.data])

  // The page behind a modal dialog is inert, its live region with it, so the card announces its
  // own changes of state — those its buttons made and those the runner made. What a button said
  // (`lead`) comes first, so the state change does not replace it.
  const seen = useRef<TaskState | undefined>(undefined)
  const lead = useRef('')
  const announce = (text: string) => {
    lead.current = text
    setMessage(text)
  }
  useEffect(() => {
    if (task.data === undefined) return
    const { key: taskKey, state, draft_failure: draftFailure, block, failure } = task.data
    const from = seen.current
    seen.current = state
    if (from === undefined || from === state) return
    const say = (latestVersion: number | null) => {
      // A task that turns Failed says why, in place of the move.
      const text =
        state === 'failed' && failure !== null && draftFailure === null
          ? failureAnnouncement(taskKey, failure.reason)
          : stateAnnouncement({
              key: taskKey,
              from,
              to: state,
              latestVersion,
              draftFailure,
              block,
            })
      setMessage(`${lead.current === '' ? '' : `${lead.current} `}${text}`)
      lead.current = ''
    }
    // A finished draft names its version; the specs are read afresh, since the notice that
    // moved the card may arrive before the one that refreshes them. The read bypasses the query
    // cache: there it would join a fetch in flight, which the next notice's invalidation cancels.
    if (from === 'spec_draft' && state === 'spec_review' && draftFailure === null)
      api.specs(taskId).then(
        (specs) => say(specs[0]?.version ?? null),
        () => say(null),
      )
    else say(null)
  }, [task.data, taskId, setMessage])
  useEffect(() => {
    if (problem) problemBox.current?.focus()
  }, [problem])

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['task', taskId] }),
      client.invalidateQueries({ queryKey: ['board'] }),
    ])
  const fail = (error: unknown) =>
    setProblem({
      text: isConflict(error)
        ? 'This card changed meanwhile; its latest state is shown.'
        : 'That did not work. Try again.',
    })
  // A button that changes the state removes itself; focus moves first to the state line, which
  // names the new state once it arrives.
  const leave = () => stateLine.current?.focus()
  useEffect(() => {
    if (!focusApprovals.current || tab !== 'approvals') return
    focusApprovals.current = false
    // The selected tab is Approvals now; found by its state, not its label.
    tabs.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [tab])
  const closeEditorRequest = useCallback(() => setEditOnSpec(false), [])
  const move = useMutation({
    mutationFn: (body: Patch) => api.patchTask(taskId, body),
    onMutate: () => setProblem(undefined),
    onError: fail,
    onSettled: refresh,
  })
  // Re-run's note: the owner's word on the failed run, sent with either Re-run button.
  const [rerunNote, setRerunNote] = useState('')
  const [noteError, setNoteError] = useState<string | undefined>()
  const [picks, setPicks] = useState<RerunPick[] | undefined>()
  const noteField = useRef<HTMLTextAreaElement>(null)
  const rerun = useMutation({
    mutationFn: (plan: 'keep' | 'again') => api.rerun(taskId, plan, rerunNote.trim()),
    onMutate: () => {
      setProblem(undefined)
      setNoteError(undefined)
    },
    onSuccess: leave,
    onError: (error) => {
      if (
        error instanceof ApiError &&
        error.code === 'validation_error' &&
        JSON.stringify(error.details ?? {}).includes('note')
      ) {
        const text = 'The note is longer than 4,000 characters.'
        setNoteError(text)
        announceAgain(`Re-run was refused: ${text}`)
        noteField.current?.focus()
      } else fail(error)
    },
    onSettled: refresh,
  })
  // Redraft spec: the same note goes to the spec-writer. A blank note sends nothing.
  const redraft = useMutation({
    mutationFn: () => api.redraft(taskId, rerunNote.trim()),
    onMutate: () => {
      setProblem(undefined)
      setNoteError(undefined)
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        error.code === 'validation_error' &&
        JSON.stringify(error.details ?? {}).includes('note')
      ) {
        const text = 'The note is longer than 4,000 characters.'
        setNoteError(text)
        announceAgain(`Redraft was refused: ${text}`)
        noteField.current?.focus()
      } else fail(error)
    },
    onSettled: refresh,
  })
  /** Refuses a note over the limit before it is sent: the field says how long it is. */
  const noteTooLong = (): boolean => {
    const text = noteLimitProblem(rerunNote.trim())
    if (text === undefined) return false
    setNoteError(text)
    announceAgain(text)
    noteField.current?.focus()
    return true
  }
  const askRedraft = (key: string) => {
    if (rerunNote.trim() === '') {
      const text = 'Say what to change in the spec.'
      setNoteError(text)
      announceAgain(text)
      noteField.current?.focus()
      return
    }
    if (noteTooLong()) return
    redraft.mutate(undefined, {
      onSuccess: () => {
        leave()
        announce(`${key} goes back to the spec-writer.`)
      },
    })
  }
  // Allow files, at a block at the tests stage: the paths the owner names, one per line.
  const [allowText, setAllowText] = useState('')
  const [allowError, setAllowError] = useState<string | undefined>()
  const allowField = useRef<HTMLTextAreaElement>(null)
  const resumeButton = useRef<HTMLButtonElement>(null)
  const allow = useMutation({
    mutationFn: (files: string[]) => api.allowFiles(taskId, files),
    onMutate: () => {
      setProblem(undefined)
      setAllowError(undefined)
    },
    onSuccess: (_task, files) => {
      setAllowText('')
      announceAgain(allowedText(files.length))
      resumeButton.current?.focus()
    },
    onError: (error) => {
      const text =
        error instanceof ApiError && error.code === 'validation_error'
          ? allowRefusal(error.details)
          : undefined
      if (text === undefined) fail(error)
      else {
        setAllowError(text)
        allowField.current?.focus()
      }
    },
    onSettled: refresh,
  })
  const askAllow = () => {
    const files = filesOf(allowText)
    if (files.length === 0) {
      setAllowError('Name at least one file')
      allowField.current?.focus()
      return
    }
    allow.mutate(files)
  }
  /** Use these files: the suggested paths join the field; nothing is sent. */
  const useSuggestedFiles = (files: string[]) => {
    const next = withSuggestedFiles(allowText, files)
    flushSync(() => {
      setAllowText(next)
      setAllowError(undefined)
    })
    allowField.current?.focus()
    allowField.current?.setSelectionRange(next.length, next.length)
    announceAgain('The suggested files are in Files to allow.')
  }
  const act = useMutation({
    mutationFn: (action: 'cancel' | 'resume') => api.action(taskId, action),
    onMutate: () => setProblem(undefined),
    onSuccess: leave,
    onError: fail,
    onSettled: refresh,
  })

  const start = useMutation({
    mutationFn: () => api.startRun(taskId),
    onMutate: () => setProblem(undefined),
    onError: fail,
    onSettled: refresh,
  })

  const askDecision = useMutation({
    mutationFn: ({ decision, mode }: { decision: 'stopped_run' | 'mark_done'; mode: HelpMode }) =>
      api.askDecisionHelp(taskId, decision, mode),
    onMutate: () => setProblem(undefined),
    onError: fail,
    onSettled: () => client.invalidateQueries({ queryKey: ['helps', taskId] }),
  })

  const step = (direction: 'up' | 'down') => {
    const card = board.data?.tasks.find((c) => c.id === taskId)
    if (board.data === undefined || card === undefined) return
    const where = LABELS[card.state]
    const body = stepPatch(card, columns(board.data.tasks)[card.state], direction)
    if (body === null)
      setMessage(
        `${card.key} is already at the ${direction === 'up' ? 'top' : 'bottom'} of ${where}.`,
      )
    else
      move.mutate(body, {
        onSuccess: () => setMessage(`${card.key} moved ${direction} in ${where}.`),
      })
  }

  const choose = useMutation({
    mutationFn: (testCommandId: string | null) =>
      api.patchTask(taskId, { test_command_id: testCommandId }),
    onMutate: () => setProblem(undefined),
    onError: fail,
    onSettled: refresh,
  })

  const items = (t: TaskView) => [
    {
      id: 'spec',
      label: 'Spec',
      panel: (
        <SpecTab
          task={t}
          onFrozen={leave}
          onGoToApprovals={() => {
            focusApprovals.current = true
            setTab('approvals')
          }}
          openEditor={editOnSpec}
          onEditorOpened={closeEditorRequest}
        />
      ),
    },
    { id: 'plan', label: 'Plan', panel: <PlanTab task={t} /> },
    { id: 'timeline', label: 'Timeline', panel: <TimelineTab task={t} /> },
    {
      id: 'approvals',
      label: 'Approvals',
      panel: (
        <ApprovalsTab
          task={t}
          onAnswered={(text) => {
            leave()
            announce(text)
          }}
          onProblem={(text) => setProblem({ text })}
          onAnnounce={announceAgain}
          onSpecDecided={(text) => {
            leave()
            if (text !== undefined) announce(text)
          }}
          onEditOnSpec={() => {
            setEditOnSpec(true)
            setTab('spec')
          }}
        />
      ),
    },
    {
      id: 'proposals',
      label: 'Proposals',
      panel: (
        <ProposalsTab
          task={t}
          onSettled={(text) => {
            announce(text)
          }}
          onProblem={(text) => setProblem({ text })}
        />
      ),
    },
    { id: 'cost', label: 'Cost', panel: <CostTab task={t} /> },
    {
      id: 'pr',
      label: 'PR',
      panel: (
        <PrTab
          task={t}
          onProblem={(text) => setProblem({ text })}
          onAnnounce={announceAgain}
          onMoved={(text) => {
            leave()
            announce(text)
          }}
        />
      ),
    },
  ]

  return (
    <Dialog
      open
      onClose={() => navigate(`/p/${key}`)}
      title={task.data?.title ?? 'Card'}
      placement="side"
      className="card-dialog"
    >
      <Loaded query={task} failure="This card could not be loaded.">
        {(t) => {
          const offered = actionsFor(
            t.state,
            t.block,
            t.plan_to_keep,
            t.awaiting_start,
            t.continuing_pr,
          )
          const decisions = decisionsFor(
            t.state,
            t.block,
            openProposals,
            t.has_pull_request,
            t.continuing_pr,
          )
          const check = decisionMode(
            'check',
            'Check what is unfinished',
            decisionHelp(helps.data ?? [], 'mark_done').check ?? NO_HELP,
          )
          const recommend = decisionMode(
            'recommend',
            'Suggest what to do',
            decisionHelp(helps.data ?? [], 'stopped_run').recommend ?? NO_HELP,
          )
          const ask = (decision: 'stopped_run' | 'mark_done') => (mode: HelpMode) =>
            askDecision.mutate({ decision, mode })
          return (
            <div className="card-body">
              <p className="state-line" ref={stateLine} tabIndex={-1}>
                {t.key} · {LABELS[t.state]}
              </p>
              {t.awaiting_start && <p className="muted">Approved, no run queued.</p>}
              <WaitingLines lines={lines} />
              {t.state === 'blocked' && t.block !== null && (
                <div className="block-reason">
                  <BlockReason block={t.block} />
                  {allowFilesOffered(t.state, t.block) && (
                    <AllowFilesForm
                      value={allowText}
                      error={allowError}
                      field={allowField}
                      busy={allow.isPending}
                      onChange={(value) => {
                        setAllowText(value)
                        setAllowError(undefined)
                      }}
                      onAllow={askAllow}
                    />
                  )}
                </div>
              )}
              {t.draft_failure !== null && (
                <p className="block-reason">The last draft did not finish: {t.draft_failure}.</p>
              )}
              {t.state === 'failed' && t.draft_failure === null && t.failure !== null && (
                <FailureLine reason={t.failure.reason} />
              )}
              <div className="card-actions">
                <Button busy={move.isPending} onClick={() => step('up')}>
                  Move up
                </Button>
                <Button busy={move.isPending} onClick={() => step('down')}>
                  Move down
                </Button>
                {offered.markDone && (
                  <Button onClick={() => move.mutate({ state: 'done' }, { onSuccess: leave })}>
                    Mark done
                  </Button>
                )}
                {decisions.includes('mark_done') && (
                  <HelpButtons modes={[check]} onAsk={ask('mark_done')} />
                )}
                {offered.resume && (
                  <Button
                    ref={resumeButton}
                    variant="primary"
                    busy={act.isPending}
                    onClick={() =>
                      act.mutate('resume', { onSuccess: () => announce(`${t.key} resumed.`) })
                    }
                  >
                    Resume
                  </Button>
                )}
                {offered.startRun && (
                  <Button
                    variant="primary"
                    busy={start.isPending}
                    onClick={() =>
                      start.mutate(undefined, {
                        onSuccess: () => {
                          leave()
                          announce(`${t.key}: run queued.`)
                        },
                      })
                    }
                  >
                    Start run
                  </Button>
                )}
                {offered.cancel && (
                  <Button variant="danger" onClick={() => act.mutate('cancel')}>
                    Cancel run
                  </Button>
                )}
                {offered.rerunKeep && t.plan_to_keep !== null && (
                  <Button
                    variant="primary"
                    busy={rerun.isPending}
                    onClick={() => {
                      if (noteTooLong()) return
                      rerun.mutate('keep', {
                        onSuccess: () =>
                          announce(
                            `${t.key} re-run with the plan from run ${t.plan_to_keep?.run ?? ''}.`,
                          ),
                      })
                    }}
                  >
                    Re-run with this plan
                  </Button>
                )}
                {offered.rerun && (
                  <Button
                    {...(offered.rerunKeep ? {} : { variant: 'primary' as const })}
                    busy={rerun.isPending}
                    onClick={() => {
                      if (noteTooLong()) return
                      rerun.mutate('again', {
                        onSuccess: () => announce(`${t.key} re-run; the planner plans again.`),
                      })
                    }}
                  >
                    Re-run and plan again
                  </Button>
                )}
                {offered.redraft && (
                  <Button busy={redraft.isPending} onClick={() => askRedraft(t.key)}>
                    Redraft spec
                  </Button>
                )}
                {decisions.includes('stopped_run') && (
                  <HelpButtons modes={[recommend]} onAsk={ask('stopped_run')} />
                )}
              </div>
              {offered.rerun && (
                <RerunNote
                  value={rerunNote}
                  error={noteError}
                  field={noteField}
                  review={latestPrReview(helps.data ?? [])}
                  picks={picks}
                  setPicks={setPicks}
                  onChange={(value) => {
                    setRerunNote(value)
                    setNoteError(undefined)
                  }}
                  onFilled={(fit) => {
                    setRerunNote(fit.note)
                    setNoteError(undefined)
                    setPicks(undefined)
                    announceAgain(
                      withFit('Pull request review put in the note for the next run.', fit),
                    )
                  }}
                  onNoFit={() => announceAgain(noFindingFits('Note for the next run'))}
                />
              )}
              <Notice className="announce">{message}</Notice>
              <Notice tone="danger" className="announce" ref={problemBox} tabIndex={-1}>
                {problem?.text}
              </Notice>
              {decisions.some(
                (decision) =>
                  decision !== 'spec_review' &&
                  decision !== 'proposal' &&
                  decision !== 'pull_request',
              ) && (
                <div className="help-results">
                  <HelpResults
                    level={3}
                    modes={[
                      ...(decisions.includes('mark_done') ? [check] : []),
                      ...(decisions.includes('stopped_run') ? [recommend] : []),
                    ]}
                    renderers={decisionRenderers(
                      check.state.subject?.spec_version ?? null,
                      undefined,
                      3,
                      undefined,
                      undefined,
                      allowFilesOffered(t.state, t.block) ? useSuggestedFiles : undefined,
                    )}
                  />
                </div>
              )}
              <TestCommandChoice
                task={t}
                onChoose={(id, said) => choose.mutate(id, { onSuccess: () => setMessage(said) })}
              />
              {t.start_result !== null && (
                <StartCommands projectKey={t.project.key} result={t.start_result} />
              )}
              <PlatformsChoice
                key={t.id}
                task={t}
                onStart={() => setProblem(undefined)}
                onSaved={setMessage}
                onFail={fail}
              />
              <PlatformWarning task={t} />
              <Tabs
                ref={tabs}
                label={`${t.key} sections`}
                items={items(t)}
                value={tab}
                onChange={setTab}
              />
            </div>
          )
        }}
      </Loaded>
    </Dialog>
  )
}

/**
 * The note field beside the Re-run buttons, and Use the pull request review: each finding of the
 * review is put in the note or left out, and Fill note writes the chosen ones after the words
 * already there. Nothing is sent. Focus goes to the field, the caret at its end.
 */
function RerunNote({
  value,
  error,
  field,
  review,
  picks,
  setPicks,
  onChange,
  onFilled,
  onNoFit,
}: {
  value: string
  error: string | undefined
  field: React.RefObject<HTMLTextAreaElement | null>
  review: { result: PrReviewResult; createdAt: string } | undefined
  picks: RerunPick[] | undefined
  setPicks: (picks: RerunPick[] | undefined) => void
  onChange: (value: string) => void
  onFilled: (fit: NoteFit) => void
  /** The limit left out every chosen finding: the note stays as it was. */
  onNoFit: () => void
}) {
  return (
    <div className="rerun-note">
      <Field
        label="Note for the next run"
        hint="Sent with either Re-run button, or with Redraft spec, which needs it."
        error={error}
      >
        <Textarea
          ref={field}
          rows={3}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      {review !== undefined && picks === undefined && (
        <Button onClick={() => setPicks(defaultRerunPicks(review.result))}>
          Use the pull request review
        </Button>
      )}
      {review !== undefined && picks !== undefined && (
        <>
          <ul>
            {review.result.findings.map((finding, index) => (
              <li key={index}>
                <strong>{finding.kind}</strong> ({finding.where}): {finding.text}{' '}
                <strong>Evidence:</strong> {finding.evidence}
                <RadioGroup
                  label={`What to do with finding ${index + 1}`}
                  value={picks[index] ?? 'out'}
                  onChange={(pick) =>
                    setPicks(picks.map((now, i) => (i === index ? (pick as RerunPick) : now)))
                  }
                >
                  <Radio value="in">Put in the note</Radio>
                  <Radio value="out">Leave out</Radio>
                </RadioGroup>
              </li>
            ))}
          </ul>
          <Button
            onClick={() => {
              const fit = fillRerunNote(value, review.result, review.createdAt, picks)
              const next = fit.note
              if (next === value && fit.leftOut > 0) {
                onNoFit()
                field.current?.focus()
                return
              }
              flushSync(() => onFilled(fit))
              field.current?.focus()
              field.current?.setSelectionRange(next.length, next.length)
            }}
          >
            Fill note
          </Button>
        </>
      )}
    </div>
  )
}

/**
 * The command a task's run tests with: a choice until the card is Done, and then what the last
 * started run used. The choice saves at once; focus stays on the select.
 */
export function TestCommandChoice({
  task,
  onChoose,
}: {
  task: TaskView
  onChoose: (id: string | null, said: string) => void
}) {
  const commands = useQuery({
    queryKey: testCommandsKey(task.project.key),
    queryFn: () => api.testCommands(task.project.key),
  })
  const line = testCommandLine(task.state, task.tested_with)
  if (task.state === 'done') return line === null ? null : <p className="muted">{line}</p>
  // A Start task's runs take the command its spec names: there is nothing to choose.
  if (task.start)
    return (
      <>
        <p>Test command: the default of the spec’s Project commands</p>
        {line !== null && <p className="muted">{line}</p>}
      </>
    )

  const list = commands.data ?? []
  const fallback = list.find((c) => c.is_default)
  const change = (value: string) => {
    if (value === '') {
      onChoose(
        null,
        `${task.key} will test with the project default (${fallback?.name ?? 'tests'}).`,
      )
      return
    }
    const chosen = list.find((c) => c.id === value)
    onChoose(value, `${task.key} will test with ${chosen?.name ?? 'that command'}.`)
  }
  return (
    <>
      <Field
        label="Test command"
        hint="Project default follows the project if its default changes; a named command does not. A run that has started keeps the command it started with, unless it stopped because that command does not exist; Resume then takes the command chosen here."
      >
        <Select value={task.test_command_id ?? ''} onChange={(e) => change(e.target.value)}>
          <option value="">{`Project default (${fallback?.name ?? 'tests'})`}</option>
          {list.map((command) => (
            <option key={command.id} value={command.id}>
              {command.name}
            </option>
          ))}
        </Select>
      </Field>
      {line !== null && <p className="muted">{line}</p>}
    </>
  )
}
