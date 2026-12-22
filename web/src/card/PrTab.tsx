import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Badge, Button, Empty, Field, Input, Loading } from '@zellige/react'
import { api, ApiError } from '../api'
import { Loaded } from '../Loaded'
import { isConflict } from '../errors'
import {
  actionProblem,
  decisionHelp,
  latestPrReview,
  NO_HELP,
  prStepControl,
  prMovedMessage,
  rerunNoteFor,
  type PrReviewResult,
} from './approvals'
import { prStatus, decisionsFor, sendBackShown } from './blocks'
import {
  decisionMode,
  decisionRenderers,
  HelpButtons,
  HelpResults,
  NEXT_STEP_LABEL,
  type ReviewActions,
} from './HelpPanel'
import { ownerSentence } from './lint'
import { SendBack } from './SendBack'
import { BuildReportTables } from './BuildReportTables'
import { buildReportGroups } from './buildReports'
import { latestDeliveryRun } from './timeline'
import type { ReportData, TaskView } from '../types'

const VERDICT_TONE = {
  pass: 'success',
  fail: 'danger',
  owner: 'warning',
  withdrawn: 'neutral',
} as const

const NOTE_TONE = {
  kept: 'success',
  dropped: 'danger',
  ruled_out: 'neutral',
  owner: 'warning',
} as const

const NOTE_TEXT = {
  kept: 'kept',
  dropped: 'dropped',
  ruled_out: 'ruled out',
  owner: 'owner',
} as const

const NOTE_SOURCE = { approval: 'Spec approval', plan: 'Plan approval' } as const

export function PrTab({
  task,
  onProblem,
  onAnnounce,
  onMoved,
}: {
  task: TaskView
  onProblem: (text: string) => void
  /** The tab's status region: "Filed …". */
  onAnnounce: (text: string) => void
  /** A step moved the card: focus goes to the card's state line, and the move is announced. */
  onMoved: (text: string) => void
}) {
  const client = useQueryClient()
  const runs = useQuery({ queryKey: ['runs', task.id], queryFn: () => api.runs(task.id) })
  const run = latestDeliveryRun(runs.data ?? [])
  const files = useQuery({
    queryKey: ['pr-files', run?.id],
    queryFn: () => api.prFiles(run!.id),
    enabled: run?.pr_number != null,
  })
  const filesId = useId()
  const proofsId = useId()
  const offered = decisionsFor(task.state, task.block, 0, task.has_pull_request).includes(
    'pull_request',
  )
  const helps = useQuery({
    queryKey: ['helps', task.id],
    queryFn: () => api.helps(task.id),
    enabled: offered,
  })
  const ask = useMutation({
    mutationFn: () => api.askDecisionHelp(task.id, 'pull_request', 'code_review'),
    onError: (error) =>
      onProblem(
        isConflict(error)
          ? 'This card changed meanwhile; its latest state is shown.'
          : 'That did not work. Try again.',
      ),
    onSettled: () => client.invalidateQueries({ queryKey: ['helps', task.id] }),
  })
  const refreshAll = () =>
    Promise.all(
      [['helps', task.id], ['task', task.id], ['runs', task.id], ['board']].map((queryKey) =>
        client.invalidateQueries({ queryKey }),
      ),
    )
  const press = useMutation({
    mutationFn: async ({ result, helpId }: { result: PrReviewResult; helpId: string }) => {
      const control = prStepControl(result)
      if (control.kind === 'merge') await api.mergeReview(task.id, helpId)
      else if (control.kind === 'merge_and_file') await api.mergeAndFileReview(task.id, helpId)
      else {
        const createdAt = (helps.data ?? []).find((help) => help.id === helpId)?.created_at ?? ''
        const fit = rerunNoteFor(result, createdAt)
        if (control.kind === 'send_back') await api.sendBack(task.id, fit.note, helpId)
        else await api.closeAndRerun(task.id, helpId, fit.note)
        return fit
      }
      return undefined
    },
    onSuccess: (fit, { result }) => {
      onMoved(prMovedMessage(prStepControl(result).kind, task.key, fit))
    },
    onError: (error) => onProblem(actionProblem(error)),
    onSettled: refreshAll,
  })
  const sendBack = useMutation({
    mutationFn: (note: string) => api.sendBack(task.id, note),
    onSuccess: () => onMoved(`${task.key} sent back with changes.`),
    onError: (error) => onProblem(actionProblem(error)),
    onSettled: refreshAll,
  })
  const fileFinding = async (helpId: string, index: number): Promise<boolean> => {
    try {
      const filed = await api.fileFinding(task.id, helpId, index)
      await client.invalidateQueries({ queryKey: ['helps', task.id] })
      onAnnounce(`Filed ${filed.key}: ${filed.title}.`)
      return true
    } catch (error) {
      onProblem(actionProblem(error))
      await client.invalidateQueries({ queryKey: ['helps', task.id] })
      return false
    }
  }
  const actions: ReviewActions = {
    ownProject: task.key.replace(/-\d+$/, ''),
    onFile: fileFinding,
    step: (result, helpId) => {
      if (result.mode !== 'code_review' || helpId === undefined || task.state !== 'review')
        return undefined
      const control = prStepControl(result)
      if (control.kind === 'no_commit') return undefined
      return {
        label: NEXT_STEP_LABEL[result.next_step],
        disabled: false,
        busy: press.isPending,
        onPress: () => press.mutate({ result, helpId }),
      }
    },
  }
  const review = decisionMode(
    'code_review',
    'Review pull request',
    decisionHelp(helps.data ?? [], 'pull_request').code_review ?? NO_HELP,
  )
  return (
    <Loaded query={runs} failure="The runs could not be loaded.">
      {(list) => {
        const latest = latestDeliveryRun(list)
        // A run that had neither a token nor gh ends on its pushed branch, with no pull request:
        // the tab names the branch, attaches one opened outside, and keeps the run's reports.
        const branchOnly =
          latest !== undefined &&
          latest.pr_url === null &&
          latest.branch !== null &&
          task.state === 'review'
        if (latest === undefined || (latest.pr_url === null && !branchOnly))
          return task.state === 'done' ? (
            <Empty title="Closed without a pull request." />
          ) : (
            <Empty title="No pull request yet">One opens when every criterion passes.</Empty>
          )
        const report = latest.artifacts.filter((a) => a.kind === 'verify_report').at(-1)?.data as
          ReportData | undefined
        const groups = buildReportGroups(latest.phases, latest.artifacts)
        const owned = ownerSentence(
          report?.criteria.filter((c) => c.status === 'owner').map((c) => c.id) ?? [],
          report?.notes?.filter((n) => n.status === 'owner').length ?? 0,
        )
        return (
          <div className="pr-tab">
            {latest.pr_url === null ? (
              <AttachPullRequest
                branch={latest.branch!}
                attach={(given) => api.attachPullRequest(task.id, given)}
                onAttached={(number) => onMoved(`Attached pull request #${number} to ${task.key}.`)}
                onAnnounce={onAnnounce}
                onSettled={refreshAll}
              />
            ) : (
              <p>
                <a href={latest.pr_url} target="_blank" rel="noreferrer">
                  Pull request #{latest.pr_number}
                  <span className="zl-visually-hidden"> (opens in a new tab)</span>
                </a>{' '}
                on <code>{latest.branch}</code> · {prStatus(task.state, latest.failure_reason)}
              </p>
            )}
            {task.state === 'review' && latest.failure_reason !== null && (
              <p>The last run did not finish: {latest.failure_reason}</p>
            )}
            {offered && (
              <>
                <div className="help-buttons">
                  <HelpButtons modes={[review]} onAsk={() => ask.mutate()} />
                </div>
                <HelpResults
                  modes={[review]}
                  level={3}
                  renderers={decisionRenderers(null, undefined, 3, undefined, actions)}
                />
              </>
            )}
            {sendBackShown(task.state, task.has_pull_request) && latest.branch !== null && (
              <SendBack
                branch={latest.branch}
                review={latestPrReview(helps.data ?? [])}
                busy={sendBack.isPending}
                onSend={(note) => sendBack.mutate(note)}
                onAnnounce={onAnnounce}
              />
            )}
            {latest.pr_url !== null && (
              <section aria-labelledby={filesId}>
                <h3 id={filesId}>Files changed</h3>
                {files.isError || files.data?.files === null ? (
                  <p>GitHub did not list the files; they are on the pull request.</p>
                ) : files.data === undefined ? (
                  <Loading />
                ) : (
                  <ul>
                    {files.data.files.map((f) => (
                      <li key={f.path}>
                        <code>{f.path}</code> <Badge tone="success">+{f.additions}</Badge>{' '}
                        <Badge tone="danger">−{f.deletions}</Badge>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            {owned !== undefined && <p>{owned}</p>}
            {report?.withdrawn !== undefined && report.withdrawn.length > 0 && (
              <>
                <p>Withdrawn by the owner at the plan gate:</p>
                <ul>
                  {report.withdrawn.map((w) => (
                    <li key={w.criterion}>
                      {w.criterion} — {w.answer}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {report && (
              <table>
                <caption>Verify report</caption>
                <thead>
                  <tr>
                    <th scope="col">Criterion</th>
                    <th scope="col">Verdict</th>
                    <th scope="col">Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {report.criteria.map((c) => (
                    <tr key={c.id}>
                      <th scope="row">{c.id}</th>
                      <td>
                        <Badge tone={VERDICT_TONE[c.status]}>{c.status}</Badge>
                      </td>
                      <td>{c.evidence}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {report?.notes !== undefined && report.notes.length > 0 && (
              <table>
                <caption>{"Owner's notes"}</caption>
                <thead>
                  <tr>
                    <th scope="col">Note</th>
                    <th scope="col">Point</th>
                    <th scope="col">Verdict</th>
                    <th scope="col">Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {report.notes.map((n, index) => (
                    <tr key={index}>
                      <td>{NOTE_SOURCE[n.note]}</td>
                      <td>{n.point}</td>
                      <td>
                        <Badge tone={NOTE_TONE[n.status]}>{NOTE_TEXT[n.status]}</Badge>
                      </td>
                      <td>{n.evidence}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <section aria-labelledby={proofsId}>
              <h3 id={proofsId}>Build proofs</h3>
              {groups.length === 0 ? (
                <p>No Build of this run saved a build report.</p>
              ) : (
                groups.map((group) => <BuildReportTables key={group.attempt} group={group} />)
              )}
              {list.some((r) => r.kind === 'delivery' && r.id !== latest.id) && (
                <p>Proofs saved by an earlier run are on that run’s Timeline.</p>
              )}
            </section>
          </div>
        )
      }}
    </Loaded>
  )
}

/** Why an attach was refused, in words that name the cause. */
export function attachProblem(error: unknown, branch: string, given: boolean): string {
  if (!(error instanceof ApiError)) return 'That did not work. Try again.'
  if (error.status === 404)
    return given
      ? 'There is no such pull request.'
      : `There is no open pull request from ${branch}.`
  if (error.code === 'validation_error')
    return 'Enter a pull request number, or its URL on this project’s repository.'
  if (error.code === 'gh_failed') {
    const reason = error.details?.stderr
    return typeof reason === 'string' && reason !== ''
      ? `The pull request could not be read from GitHub: ${reason}`
      : 'GitHub did not answer.'
  }
  if (error.details?.reason === 'not_open') return 'That pull request is not open.'
  if (error.details?.reason === 'other_branch') return `That pull request is not from ${branch}.`
  if (error.status === 409) return 'This card changed meanwhile; its latest state is shown.'
  return 'That did not work. Try again.'
}

/** The pull request opened outside a run: found by the run's branch, or named by the owner. */
function AttachPullRequest({
  branch,
  attach,
  onAttached,
  onAnnounce,
  onSettled,
}: {
  branch: string
  attach: (given?: number | string) => Promise<{ number: number }>
  onAttached: (number: number) => void
  onAnnounce: (text: string) => void
  onSettled: () => Promise<unknown>
}) {
  const [value, setValue] = useState('')
  const [findError, setFindError] = useState('')
  const [fieldError, setFieldError] = useState<string>()
  const field = useRef<HTMLInputElement>(null)
  const clear = () => {
    setFindError('')
    setFieldError(undefined)
  }
  const send = useMutation({
    mutationFn: (given: number | string | undefined) => attach(given),
    onMutate: clear,
    onSuccess: (made) => onAttached(made.number),
    onError: (error, given) => {
      const text = attachProblem(error, branch, given !== undefined)
      if (given === undefined) setFindError(text)
      else {
        setFieldError(text)
        field.current?.focus()
      }
      onAnnounce(text)
    },
    onSettled,
  })
  return (
    <>
      <p>
        No pull request was opened for the branch <code>{branch}</code>. Once one is open, find it,
        or give its number or URL.
      </p>
      <p>
        <Button
          type="button"
          busy={send.isPending && send.variables === undefined}
          onClick={() => send.mutate(undefined)}
        >
          Find pull request
        </Button>
      </p>
      {findError !== '' && <p>{findError}</p>}
      <form
        className="register"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          const given = value.trim()
          if (given === '') {
            const text = 'Enter a pull request number or URL.'
            setFieldError(text)
            onAnnounce(text)
            field.current?.focus()
            return
          }
          send.mutate(/^\d+$/.test(given) ? Number(given) : given)
        }}
      >
        <Field label="Pull request number or URL" error={fieldError}>
          <Input
            ref={field}
            value={value}
            autoComplete="off"
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
        <Button type="submit" busy={send.isPending && send.variables !== undefined}>
          Attach pull request
        </Button>
      </form>
    </>
  )
}
