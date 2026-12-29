import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Field, Input, Notice } from '@zellige/react'
import { api, ApiError, type RunSettings } from '../api'
import { useMe } from '../auth/AuthGate'
import { invalidField } from '../errors'

const SAVE_FAILED = 'The run settings could not be saved. Try again.'

/** What was sent, as words for a refusal to name. */
export function runSettingsProblem(error: unknown, sent: RunSettings): string {
  const field = invalidField(error)
  if (field === 'run_limit')
    return `${sent.run_limit} is not a number of runs. Enter a whole number from 1 to 10.`
  if (field === 'run_image')
    return `${sent.run_image} is not an image name. Enter one without spaces that does not start with a dash.`
  const name = error instanceof ApiError ? error.details?.name : undefined
  if (field === 'container_env' && typeof name === 'string')
    return `${name} cannot be given to a container. Remove it and save again.`
  return SAVE_FAILED
}

/** The names typed, separated by spaces or commas. */
const namesIn = (text: string) => text.split(/[\s,]+/).filter((name) => name !== '')

/**
 * How many of the project's runs go at once, and what their containers are given. A save that
 * works says so in the page's status region and leaves focus on the button; one that fails says
 * so in an alert, which takes focus.
 */
export function ProjectRuns({
  projectKey,
  saved,
  announce,
}: {
  projectKey: string
  saved: RunSettings
  announce: (text: string) => void
}) {
  const client = useQueryClient()
  const hosted = useMe()?.mode === 'hosted'
  const heading = useId()
  const [limit, setLimit] = useState(String(saved.run_limit))
  const [image, setImage] = useState(saved.run_image ?? '')
  const [names, setNames] = useState(saved.container_env.join(' '))
  const alert = useRef<HTMLDivElement>(null)
  const save = useMutation({
    mutationFn: (settings: RunSettings) => api.setRunSettings(projectKey, settings),
    onMutate: () => announce(''),
    onSuccess: async (project) => {
      setNames(project.container_env.join(' '))
      announce('Run settings saved.')
      await client.invalidateQueries({ queryKey: ['projects'] })
    },
  })
  useEffect(() => {
    if (save.isError) alert.current?.focus()
  }, [save.isError])
  return (
    <section aria-labelledby={heading}>
      <h2 id={heading}>Runs</h2>
      <p>
        {hosted
          ? "Above 1, each new run is isolated in a Linux container. That needs Docker with Linux containers and BOARD_CLAUDE_TOKEN on the runner's machine, and the project's setup and test commands run on Linux."
          : "Above 1, each new run is isolated in a Linux container. That needs Docker with Linux containers on the runner's machine and a Claude account chosen under How Claude signs in, and the project's setup and test commands run on Linux."}
      </p>
      <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
        {save.isError ? runSettingsProblem(save.error, save.variables) : ''}
      </Notice>
      <form
        className="register"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          save.mutate({
            run_limit: Number(limit),
            run_image: image.trim() === '' ? null : image.trim(),
            container_env: namesIn(names),
          })
        }}
      >
        <Field label="Runs at once">
          <Input
            type="number"
            min={1}
            max={10}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </Field>
        <Field label="Container image">
          <Input
            value={image}
            autoComplete="off"
            placeholder="The board's default"
            onChange={(e) => setImage(e.target.value)}
          />
        </Field>
        <Field label="Variables for containers">
          <Input value={names} autoComplete="off" onChange={(e) => setNames(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" busy={save.isPending}>
          Save run settings
        </Button>
      </form>
    </section>
  )
}
