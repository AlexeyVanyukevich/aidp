import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Field, Notice, Textarea } from '@zellige/react'
import { api } from '../api'
import type { StartView } from '../types'

/** Outside `board`, so no event of the board's reads origin again. */
const startKey = (key: string) => ['start', key]

/**
 * Start the project on an empty repository, or why it is not offered. It reads origin, so it has
 * a query of its own that the board does not wait for.
 */
export function StartProject({
  projectKey,
  baseBranch,
  onStarted,
}: {
  projectKey: string
  baseBranch: string
  onStarted: (taskKey: string) => void
}) {
  const client = useQueryClient()
  const [description, setDescription] = useState('')
  const [blank, setBlank] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const alert = useRef<HTMLDivElement>(null)
  const heading = useId()
  const start = useQuery({
    queryKey: startKey(projectKey),
    queryFn: () => api.startState(projectKey),
    staleTime: Infinity,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const send = useMutation({
    mutationFn: () => api.startProject(projectKey, description),
    onSuccess: (task) => {
      client.setQueryData<StartView>(startKey(projectKey), {
        state: 'open_task',
        branches: [],
        task: task.key,
        unpushed: null,
      })
      onStarted(task.key)
    },
    onError: () => void client.invalidateQueries({ queryKey: startKey(projectKey) }),
  })

  useEffect(() => {
    if (send.error !== null) alert.current?.focus()
  }, [send.error])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const missing = description.trim() === ''
    setBlank(missing)
    if (missing) field.current?.focus()
    else send.mutate()
  }

  const view = start.data
  return (
    <>
      {send.error !== null && (
        <Notice tone="danger" ref={alert} tabIndex={-1}>
          {send.error.message}
        </Notice>
      )}
      {view === undefined && start.isError && <Unchecked />}
      {view?.state === 'unknown' && <Unchecked />}
      {view?.state === 'no_base' && (
        <p>
          origin has no branch {baseBranch}. Its branches are {view.branches.join(', ')}. Start the
          project is not offered.
        </p>
      )}
      {view?.state === 'unpushed_code' && view.unpushed !== null && (
        <>
          <p>This clone holds code that origin does not have.</p>
          <Listed label="Branches" entries={view.unpushed.branches} />
          <Listed label="Files never committed" entries={view.unpushed.paths} />
          {view.unpushed.more && <p>and more</p>}
          <p>
            Push the code to {baseBranch} on origin. Remove or git-ignore files that are not part of
            the project. Start the project is not offered.
          </p>
        </>
      )}
      {view?.state === 'offered' && (
        <section aria-labelledby={heading} className="start-project">
          <h2 id={heading}>Start the project</h2>
          <form onSubmit={submit}>
            <Field
              label="What is this project for?"
              error={blank ? 'Say what the project is for.' : undefined}
            >
              <Textarea
                ref={field}
                rows={4}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <Button type="submit" busy={send.isPending}>
              Start the project
            </Button>
          </form>
        </section>
      )}
    </>
  )
}

const Unchecked = () => <p>The board could not check whether this repository is empty.</p>

/** A labelled list, shown only when it has entries. */
function Listed({ label, entries }: { label: string; entries: string[] }) {
  const id = useId()
  if (entries.length === 0) return null
  return (
    <>
      <p id={id}>{label}</p>
      <ul aria-labelledby={id}>
        {entries.map((entry) => (
          <li key={entry}>{entry}</li>
        ))}
      </ul>
    </>
  )
}
