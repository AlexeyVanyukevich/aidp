import { useQuery } from '@tanstack/react-query'
import { Button, Dialog, Loading, Notice } from '@zellige/react'
import { api } from '../api'
import type { Member } from '../types'

/** What removing a member with `count` unfinished runs of the project does. */
export function MemberRemovalBody({ count, projectKey }: { count: number; projectKey: string }) {
  if (count === 0) return <p>No unfinished runs will fail.</p>
  const runs = count === 1 ? '1 unfinished run' : `${count} unfinished runs`
  return <p>{`${runs} they started in ${projectKey} will fail. Work not pushed is lost.`}</p>
}

/** Asks before removing; the count is read as it opens. */
export function RemoveMemberDialog({
  projectKey,
  member,
  busy,
  failed,
  onCancel,
  onConfirm,
}: {
  projectKey: string
  member: Member
  busy: boolean
  /** The removal was tried and refused. */
  failed: boolean
  onCancel: () => void
  /** Takes the count the dialog stated. */
  onConfirm: (count: number) => void
}) {
  const fresh = useQuery({
    queryKey: ['member-count', projectKey, member.user_id],
    queryFn: async () => (await api.unfinishedRuns(projectKey, member.user_id)).unfinished_runs,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  })
  return (
    <Dialog
      open
      onClose={onCancel}
      title={`Remove ${member.email}?`}
      footer={
        <>
          <Button type="button" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            busy={busy}
            disabled={fresh.data === undefined}
            onClick={() => {
              if (fresh.data !== undefined) onConfirm(fresh.data)
            }}
          >
            Remove member
          </Button>
        </>
      }
    >
      {fresh.data !== undefined ? (
        <MemberRemovalBody count={fresh.data} projectKey={projectKey} />
      ) : fresh.isError ? (
        <Notice tone="danger">
          Their unfinished runs could not be counted, so they cannot be removed yet. Close this and
          try again.
        </Notice>
      ) : (
        <Loading label="Counting their unfinished runs" />
      )}
      <Notice tone="danger" className="announce">
        {failed ? 'The member could not be removed. Try again.' : ''}
      </Notice>
    </Dialog>
  )
}
