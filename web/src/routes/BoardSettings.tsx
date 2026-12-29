import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, Field, Input, Notice, Select } from '@zellige/react'
import { api } from '../api'
import { useMe } from '../auth/AuthGate'
import { invalidField } from '../errors'
import { Loaded } from '../Loaded'
import { usePage } from '../page'
import type { BoardSettings as Stored } from '../types'

const SAVE_FAILED = 'Settings: they could not be saved. Try again.'
const NONE = ''

/** What was sent, as words for a refusal to name; it begins with the field's name. */
export function boardSettingsProblem(error: unknown, ceiling: string): string {
  const field = invalidField(error)
  if (field === 'context_ceiling_tokens')
    return `Context ceiling: ${ceiling} is not a number of tokens. Enter a whole number above 0.`
  if (field === 'board_project_key')
    return "The board's own project: choose None or a project of this board."
  return SAVE_FAILED
}

/** The hosted board's read-only values: the project's key only to a member. */
export function HostedValues({ settings }: { settings: Stored }) {
  const project =
    settings.board_project_key !== null
      ? settings.board_project_key
      : settings.board_project_set
        ? 'Set'
        : 'None'
  return (
    <>
      <p>
        These are changed by the board&apos;s operator with <code>./run settings:set</code>.
      </p>
      <dl className="values">
        <dt>Resume after a usage limit</dt>
        <dd>{settings.resume_at_reset ? 'On' : 'Off'}</dd>
        <dt>Context ceiling</dt>
        <dd>{`${settings.context_ceiling_tokens} tokens`}</dd>
        <dt>The board&apos;s own project</dt>
        <dd>{project}</dd>
      </dl>
      <p className="note">
        Whether a runner accepts a Claude Code newer than the tested series is each runner&apos;s
        own switch, on the Runners page.
      </p>
    </>
  )
}

/**
 * The board-wide settings. On a local board the owner edits them; a save that works says so in
 * the status region and leaves focus on the button, one that fails says so in an alert, which
 * takes focus. On a hosted board they are text, changed by the board's operator.
 */
export function BoardSettings() {
  const heading = usePage('Settings', 'board-settings')
  const hosted = useMe()?.mode === 'hosted'
  const settings = useQuery({ queryKey: ['board-settings'], queryFn: api.boardSettings })
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, enabled: !hosted })
  const [status, setStatus] = useState('')
  return (
    <main className="page">
      <h1 ref={heading} tabIndex={-1}>
        Settings
      </h1>
      <Notice className="announce">{status}</Notice>
      <Loaded query={settings} failure="The settings could not be loaded.">
        {(stored) =>
          hosted ? (
            <HostedValues settings={stored} />
          ) : (
            <Loaded query={projects} failure="The settings could not be loaded.">
              {(list) => (
                <Form
                  stored={stored}
                  keys={list.map((project) => project.key)}
                  announce={setStatus}
                />
              )}
            </Loaded>
          )
        }
      </Loaded>
    </main>
  )
}

function Form({
  stored,
  keys,
  announce,
}: {
  stored: Stored
  keys: string[]
  announce: (text: string) => void
}) {
  const client = useQueryClient()
  const [resume, setResume] = useState(stored.resume_at_reset)
  const [ceiling, setCeiling] = useState(String(stored.context_ceiling_tokens))
  const [allow, setAllow] = useState(stored.claude_allow_untested)
  const [project, setProject] = useState(stored.board_project_key ?? NONE)
  const alert = useRef<HTMLDivElement>(null)
  const save = useMutation({
    mutationFn: (changes: Partial<Stored>) => api.saveBoardSettings(changes),
    onMutate: () => announce(''),
    onSuccess: async () => {
      announce('Settings saved.')
      await client.invalidateQueries({ queryKey: ['board-settings'] })
    },
  })
  useEffect(() => {
    if (save.isError) alert.current?.focus()
  }, [save.isError])
  const stale = stored.board_project_key !== null && !keys.includes(stored.board_project_key)
  return (
    <>
      <p className="hint">These apply from the next run. No restart is needed.</p>
      <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
        {save.isError ? boardSettingsProblem(save.error, ceiling) : ''}
      </Notice>
      <form
        className="register"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          const changes: Partial<Stored> = {
            resume_at_reset: resume,
            context_ceiling_tokens: Number(ceiling),
            claude_allow_untested: allow,
          }
          // The project is sent only when the owner changed it.
          if (project !== (stored.board_project_key ?? NONE))
            changes.board_project_key = project === NONE ? null : project
          save.mutate(changes)
        }}
      >
        <Checkbox checked={resume} onChange={setResume}>
          Resume a run blocked by a usage limit once the limit resets
        </Checkbox>
        <Field
          label="Context ceiling (tokens)"
          hint="A Build session whose context reaches this ends at its next clean commit."
        >
          <Input
            type="number"
            min={1}
            value={ceiling}
            onChange={(e) => setCeiling(e.target.value)}
          />
        </Field>
        <Field
          label="The board's own project"
          hint="A run on any other project keeps the board out of its repository."
        >
          <Select value={project} onChange={(e) => setProject(e.target.value)}>
            <option value={NONE}>None</option>
            {stale && stored.board_project_key !== null ? (
              <option value={stored.board_project_key}>
                {`${stored.board_project_key} (no such project)`}
              </option>
            ) : null}
            {keys.map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </Select>
        </Field>
        <Checkbox
          checked={allow}
          onChange={setAllow}
          description="Lets runs go on a Claude Code newer than the tested series. Off by default."
        >
          Allow an untested Claude Code
        </Checkbox>
        <Button type="submit" variant="primary" busy={save.isPending}>
          Save settings
        </Button>
      </form>
    </>
  )
}
