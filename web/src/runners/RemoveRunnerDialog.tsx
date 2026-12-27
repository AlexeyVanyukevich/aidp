import { useQuery } from '@tanstack/react-query'
import { Button, Dialog, Loading, Notice } from '@zellige/react'
import { api } from '../api'
import type { RunnerView } from '../types'

/** What removing a runner that holds `count` unfinished runs does. */
export function RunnerRemovalBody({ count }: { count: number }) {
  const fails =
    count === 0
      ? 'No unfinished runs will fail.'
      : count === 1
        ? '1 unfinished run it holds will fail. Work not pushed stays only on that machine.'
        : `${count} unfinished runs it holds will fail. Work not pushed stays only on that machine.`
  return (
    <>
      <p>{fails}</p>
      <p>Its key stops working at once.</p>
    </>
  )
}

/** Asks before removing; the count is read as it opens, never taken from the list behind it. */
export function RemoveRunnerDialog({
  runner,
  busy,
  failed,
  onCancel,
  onConfirm,
}: {
  runner: RunnerView
  busy: boolean
  /** The removal was tried and refused. */
  failed: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const fresh = useQuery({
    queryKey: ['runner-count', runner.id],
    queryFn: async () => {
      const found = (await api.runners()).find((item) => item.id === runner.id)
      if (found === undefined) throw new Error('the runner is gone')
      return found.unfinished_runs
    },
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  })
  return (
    <Dialog
      open
      onClose={onCancel}
      title={`Remove runner ${runner.name}?`}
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
            onClick={onConfirm}
          >
            Remove runner
          </Button>
        </>
      }
    >
      {fresh.data !== undefined ? (
        <RunnerRemovalBody count={fresh.data} />
      ) : fresh.isError ? (
        <Notice tone="danger">
          Its unfinished runs could not be counted, so it cannot be removed yet. Close this and try
          again.
        </Notice>
      ) : (
        <Loading label="Counting its unfinished runs" />
      )}
      <Notice tone="danger" className="announce">
        {failed ? 'The runner could not be removed. Try again.' : ''}
      </Notice>
    </Dialog>
  )
}
