import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, Field, Input, Notice, Radio, RadioGroup } from '@zellige/react'
import { api, ApiError } from '../api'
import { invalidField } from '../errors'
import type { RunnerInput } from '../types'

export interface ProjectChoice {
  key: string
  name: string
}

interface Problem {
  field: 'name' | 'projects' | 'form'
  message: string
}

const FAILED = 'The runner could not be saved. Try again.'

/** A runner's name and the projects it serves: the form that adds one and the one that edits it. */
export function RunnerForm({
  projects,
  initial,
  submitLabel,
  focusName,
  onSubmit,
  onCancel,
}: {
  projects: ProjectChoice[]
  initial?: RunnerInput
  submitLabel: string
  /** Puts focus in Name as the form appears. */
  focusName: boolean
  onSubmit: (input: RunnerInput) => Promise<unknown>
  onCancel?: () => void
}) {
  const client = useQueryClient()
  const served = initial?.projects ?? 'all'
  const [name, setName] = useState(initial?.name ?? '')
  const [scope, setScope] = useState(served === 'all' ? 'all' : 'some')
  const [ticked, setTicked] = useState<string[]>(served === 'all' ? [] : served)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Problem>()
  const nameInput = useRef<HTMLInputElement>(null)
  const onlyThese = useRef<HTMLInputElement>(null)

  // Once, as the form appears: a later render must not take focus back.
  const focusOnArrival = useRef(focusName)
  useEffect(() => {
    if (focusOnArrival.current) nameInput.current?.focus()
  }, [])
  useEffect(() => {
    if (problem?.field === 'name') nameInput.current?.focus()
    if (problem?.field === 'projects') onlyThese.current?.focus()
  }, [problem])

  const explain = async (error: unknown, chosen: string[]): Promise<Problem> => {
    if (error instanceof ApiError && error.code === 'conflict')
      return { field: 'name', message: 'You already have a runner with that name.' }
    if (invalidField(error) === 'name') return { field: 'name', message: 'Use 1 to 60 characters.' }
    if (error instanceof ApiError && error.status === 404) {
      // A project the user has left since the page was read.
      let now: ProjectChoice[] | undefined
      try {
        now = await api.projects()
      } catch {
        return { field: 'form', message: FAILED }
      }
      const left = chosen.filter((key) => now.every((project) => project.key !== key))
      if (left.length > 0) {
        await client.invalidateQueries({ queryKey: ['projects'] })
        return {
          field: 'projects',
          message: `You are no longer a member of ${left.join(', ')}. Check the projects and save again.`,
        }
      }
    }
    return { field: 'form', message: FAILED }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const chosen = ticked.filter((key) => projects.some((project) => project.key === key))
    if (scope === 'some' && chosen.length === 0) {
      setProblem({ field: 'projects', message: 'Tick at least one project.' })
      return
    }
    setBusy(true)
    setProblem(undefined)
    try {
      await onSubmit({ name, projects: scope === 'all' ? 'all' : chosen })
    } catch (error) {
      setProblem(await explain(error, chosen))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="register" noValidate onSubmit={(event) => void submit(event)}>
      <Field label="Name" error={problem?.field === 'name' ? problem.message : undefined}>
        <Input
          ref={nameInput}
          name="runner-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <RadioGroup
        label="Which projects it serves"
        value={scope}
        onChange={setScope}
        error={problem?.field === 'projects' ? problem.message : undefined}
      >
        <Radio value="all">All my projects</Radio>
        <Radio value="some" ref={onlyThese}>
          Only these
        </Radio>
      </RadioGroup>
      {scope === 'some' ? (
        <div className="runner-projects">
          {projects.map((project) => (
            <Checkbox
              key={project.key}
              checked={ticked.includes(project.key)}
              onChange={(on) =>
                setTicked((now) =>
                  on ? [...now, project.key] : now.filter((key) => key !== project.key),
                )
              }
            >
              {`${project.key}: ${project.name}`}
            </Checkbox>
          ))}
        </div>
      ) : null}
      <Notice tone="danger" className="announce">
        {problem?.field === 'form' ? problem.message : ''}
      </Notice>
      <div className="runner-actions">
        <Button type="submit" variant="primary" busy={busy}>
          {submitLabel}
        </Button>
        {onCancel === undefined ? null : (
          <Button type="button" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  )
}
