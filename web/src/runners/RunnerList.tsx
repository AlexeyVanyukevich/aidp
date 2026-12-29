import { useEffect, useRef, useState, type Ref } from 'react'
import { Badge, Button, Checkbox, Loading, Notice } from '@zellige/react'
import type { RunnerInput, RunnerView } from '../types'
import { RunnerForm, type ProjectChoice } from './RunnerForm'

const seenAt = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

function Status({ runner }: { runner: RunnerView }) {
  if (runner.connected) return <Badge tone="success">Connected</Badge>
  if (runner.last_seen_at === null) return <Badge>Never connected</Badge>
  return <Badge tone="warning">{`Offline, last seen ${seenAt(runner.last_seen_at)}`}</Badge>
}

const unfinished = (count: number) =>
  count === 0 ? 'No unfinished runs' : `${count} unfinished ${count === 1 ? 'run' : 'runs'}`

interface Actions {
  projects: ProjectChoice[]
  onSave: (runner: RunnerView, input: RunnerInput) => Promise<unknown>
  onRemove: (runner: RunnerView) => void
  /** Saves the runner's untested-Claude switch; the row shows the switch only when it is given. */
  onAllow?: (runner: RunnerView, allow: boolean) => void
}

/** One runner, as a line or as its edit form; focus returns to Edit when the form closes. */
function Row({ runner, projects, onSave, onRemove, onAllow }: Actions & { runner: RunnerView }) {
  const [editing, setEditing] = useState(false)
  const edit = useRef<HTMLButtonElement>(null)
  const closed = useRef(false)
  useEffect(() => {
    if (!editing && closed.current) edit.current?.focus()
    closed.current = false
  }, [editing])
  const close = () => {
    closed.current = true
    setEditing(false)
  }
  if (editing)
    return (
      <li>
        <RunnerForm
          projects={projects}
          initial={{ name: runner.name, projects: runner.projects }}
          submitLabel="Save"
          focusName
          onSubmit={async (input) => {
            await onSave(runner, input)
            close()
          }}
          onCancel={close}
        />
      </li>
    )
  return (
    <li>
      <strong>{runner.name}</strong>
      <Status runner={runner} />
      <span className="muted">
        {runner.projects === 'all' ? 'All my projects' : runner.projects.join(', ')}
      </span>
      <span className="muted">{unfinished(runner.unfinished_runs)}</span>
      <Button ref={edit} type="button" onClick={() => setEditing(true)}>
        {`Edit ${runner.name}`}
      </Button>
      <Button type="button" onClick={() => onRemove(runner)}>
        {`Remove ${runner.name}`}
      </Button>
      {onAllow === undefined ? null : (
        <Checkbox
          checked={runner.allow_untested ?? false}
          onChange={(checked) => onAllow(runner, checked)}
        >
          {`Allow an untested Claude Code on ${runner.name}`}
        </Checkbox>
      )}
    </li>
  )
}

export function RunnerList({
  runners,
  failed,
  listRef,
  ...actions
}: Actions & {
  runners: RunnerView[] | undefined
  failed: boolean
  /** The list itself, which takes focus after a removal. */
  listRef?: Ref<HTMLUListElement>
}) {
  if (runners === undefined)
    return failed ? <Notice tone="danger">Your runners could not be loaded.</Notice> : <Loading />
  return (
    <>
      <ul ref={listRef} tabIndex={-1} className="projects runners" aria-label="Your runners">
        {runners.map((runner) => (
          <Row key={runner.id} runner={runner} {...actions} />
        ))}
      </ul>
      {runners.length === 0 ? (
        <p className="muted">You have no runners. Without one, your runs on this board wait.</p>
      ) : null}
    </>
  )
}
