import { useId } from 'react'
import { Link } from 'react-router'
import { Badge, Button, Markdown } from '@zellige/react'
import { ApiError } from '../api'
import { PlatformBadges } from '../PlatformBadges'
import type { HelpView, ProposalOutcome, ProposalView } from '../types'
import { ProposalHelpPanel } from './HelpPanel'
import './card.css'

/** What a card reads of a proposal: a task's proposal and a project's idea alike. */
export type CardProposal = Omit<ProposalView, 'run'>

export const outcomeText = (outcome: ProposalOutcome | null): string =>
  outcome === null
    ? 'open'
    : outcome === 'file'
      ? 'filed'
      : outcome === 'workaround'
        ? 'filed with workaround'
        : outcome === 'wait'
          ? 'waiting'
          : 'dismissed'

/** The label of a settle button, which is also its accessible name. */
export function variantLabel(variant: ProposalOutcome, project: string): string {
  if (variant === 'file') return `File in ${project}`
  if (variant === 'workaround') return `Use the workaround and file in ${project}`
  if (variant === 'wait') return 'Wait for it'
  return 'Dismiss'
}

/** What the status region says once a proposal is settled. */
export function settledText(proposal: CardProposal): string {
  const key = proposal.filed_task?.key ?? ''
  if (proposal.outcome === 'file') return `Filed ${key}: ${proposal.title}.`
  if (proposal.outcome === 'workaround')
    return `Filed ${key} with the workaround: ${proposal.title}.`
  return `Dismissed: ${proposal.title}.`
}

/** What the problem region says when a settle fails. */
export function settleProblem(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) {
    const reason = error.details?.reason
    if (reason === 'settled')
      return 'This proposal was settled meanwhile; its latest state is shown.'
    if (reason === 'duplicate')
      return `${String(error.details?.key)} (${String(error.details?.state)}) already has this title. Dismiss the proposal, or file the task by hand under another title.`
  }
  return 'That did not work. Try again.'
}

/** The proposals whose ids were not seen before; the first load sees all of them. */
export function arrivals<P extends { id: string }>(seen: Set<string> | undefined, list: P[]): P[] {
  if (seen === undefined) return []
  return list.filter((proposal) => !seen.has(proposal.id))
}

/** The help of one proposal: busy while in flight, its latest result, and a failure. */
export function proposalHelp(helps: HelpView[], proposalId: string) {
  const mine = helps
    .filter((help) => help.decision === 'proposal' && help.subject?.proposal_id === proposalId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
  const latest = mine[0]
  const done = mine.find((help) => help.status === 'succeeded')
  return {
    busy: latest?.status === 'queued' || latest?.status === 'running',
    result: done?.result?.mode === 'advise' ? done.result : undefined,
    failure: latest?.status === 'failed' ? (latest.reason ?? 'the helper failed') : undefined,
  }
}

/** What the status region says of a proposal's help that ended; null for a stopped one. */
export function proposalHelpAnnouncement(help: HelpView, title: string): string | null {
  if (help.status === 'failed')
    return `No suggested settlement for "${title}": ${help.reason ?? 'the helper failed'}.`
  if (help.status === 'succeeded') return `Suggested settlement ready for "${title}".`
  return null
}

/**
 * One proposal: what it says, and the buttons that settle it while it is open. `level` is its
 * heading's. An idea belongs to no task, so it says neither how it relates to one nor in which
 * phase it was proposed.
 */
export function ProposalCard({
  proposal,
  level,
  idea = false,
  helps,
  busyVariant,
  headingRef,
  onSettle,
  onAsk,
}: {
  proposal: CardProposal
  level: 3 | 4
  idea?: boolean
  helps: HelpView[]
  busyVariant: ProposalOutcome | undefined
  headingRef: (node: HTMLHeadingElement | null) => void
  onSettle: (variant: ProposalOutcome) => void
  onAsk: () => void
}) {
  const id = useId()
  const help = proposalHelp(helps, proposal.id)
  const open = proposal.outcome === null
  const Heading = `h${level}` as const
  const below = level === 3 ? 4 : 5
  return (
    <article aria-labelledby={`${id}-title`} className="zl-card proposal">
      <Heading id={`${id}-title`} ref={headingRef} tabIndex={-1}>
        {proposal.title}
      </Heading>
      <p className="proposal-line">
        <Badge>{proposal.kind}</Badge>{' '}
        {!idea && (
          <>
            <Badge>{proposal.related ? 'related' : 'unrelated'}</Badge>{' '}
          </>
        )}
        <Badge tone={open ? 'warning' : proposal.outcome === 'dismiss' ? 'neutral' : 'success'}>
          {outcomeText(proposal.outcome)}
        </Badge>{' '}
        <PlatformBadges platforms={proposal.platforms} />
        <span>{`To ${proposal.project}${idea ? '' : ` · proposed in ${proposal.phase}`}`}</span>
      </p>
      {proposal.filed_task !== null && (
        <p>
          <Link to={`/p/${proposal.filed_task.key.replace(/-\d+$/, '')}/${proposal.filed_task.id}`}>
            {proposal.filed_task.key}
          </Link>
        </p>
      )}
      {proposal.bearing_md !== null && proposal.bearing_md.trim() !== '' && (
        <div>
          <p>
            <strong>
              {proposal.related ? 'How it bears on this task:' : 'Why it came up here:'}
            </strong>
          </p>
          <Markdown source={proposal.bearing_md} headingLevel={below} />
        </div>
      )}
      <details>
        <summary>Description</summary>
        <Markdown source={proposal.description_md} headingLevel={below} />
      </details>
      {proposal.workaround_md !== null && (
        <details>
          <summary>Proposed workaround</summary>
          <Markdown source={proposal.workaround_md} headingLevel={below} />
        </details>
      )}
      {open && (
        <div className="card-actions">
          {proposal.offered.map((variant) => (
            <Button
              key={variant}
              {...(variant === 'file' ? { variant: 'primary' as const } : {})}
              busy={busyVariant === variant}
              aria-describedby={`${id}-title`}
              onClick={() => {
                if (busyVariant === undefined) onSettle(variant)
              }}
            >
              {variantLabel(variant, proposal.project)}
            </Button>
          ))}
          <Button
            busy={help.busy}
            aria-describedby={`${id}-title`}
            onClick={() => {
              if (!help.busy) onAsk()
            }}
          >
            Suggest how to settle
          </Button>
        </div>
      )}
      {open && (
        <ProposalHelpPanel
          title={proposal.title}
          failure={help.failure}
          suggestion={
            help.result?.variant === undefined
              ? undefined
              : {
                  suggested: variantLabel(help.result.variant, proposal.project),
                  reasoning: help.result.reasoning,
                  unsure: help.result.unsure,
                }
          }
          level={below}
        />
      )}
    </article>
  )
}
