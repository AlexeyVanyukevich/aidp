import { useEffect, useId, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Field, Input, Notice, Radio, RadioGroup, Select } from '@zellige/react'
import { api, ApiError } from '../api'
import { useAnnouncer } from '../announce'
import { useMe } from '../auth/AuthGate'
import { InvitationSection } from '../auth/InvitationForm'
import { MembersList } from '../auth/MembersList'
import { RemoveMemberDialog } from '../auth/RemoveMemberDialog'
import { invalidField } from '../errors'
import { commandProblem } from '../projectProblems'
import { Loaded } from '../Loaded'
import { usePage } from '../page'
import { ProjectRuns } from './ProjectRuns'
import { testCommandsKey } from '../stream'
import type { BatchSuggest, Member, ProjectWithLinks, TestCommand } from '../types'

const NAME_PROBLEM = 'Use 1 to 40 characters that no other test command of this project uses.'
const COMMAND_PROBLEM = 'Enter a command of up to 500 characters that runs in that repository.'
const SAVE_FAILED = 'The test command could not be saved. Try again.'
const REMOVE_FAILED = 'The test command could not be removed. Try again.'

export function Settings() {
  const { key = '' } = useParams()
  const heading = usePage(`${key} settings`, `settings:${key}`)
  const commands = useQuery({
    queryKey: testCommandsKey(key),
    queryFn: () => api.testCommands(key),
  })
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects })
  const [status, setStatus] = useState('')

  return (
    <main className="page">
      <Link to={`/p/${key}`} aria-label={`Board of ${key}`}>
        Board
      </Link>
      <h1 ref={heading} tabIndex={-1}>{`${key} settings`}</h1>
      <Notice className="announce">{status}</Notice>
      <Loaded query={commands} failure="This project could not be loaded.">
        {(list) => <TestCommands projectKey={key} list={list} announce={setStatus} />}
      </Loaded>
      <Loaded query={projects} failure="This project could not be loaded.">
        {(list) => {
          const project = list.find((entry) => entry.key === key)
          return project === undefined ? null : (
            <CommandTimeout
              key={key}
              projectKey={key}
              saved={project.test_timeout_seconds}
              announce={setStatus}
            />
          )
        }}
      </Loaded>
      <Loaded query={projects} failure="This project could not be loaded.">
        {(list) => {
          const saved = list.find((project) => project.key === key)?.batch_suggest
          return saved === undefined ? null : (
            <BatchSuggestions projectKey={key} saved={saved} announce={setStatus} />
          )
        }}
      </Loaded>
      <Loaded query={projects} failure="This project could not be loaded.">
        {(list) => {
          const project = list.find((entry) => entry.key === key)
          return project === undefined ? null : (
            <GithubToken projectKey={key} saved={project.has_github_token} announce={setStatus} />
          )
        }}
      </Loaded>
      <Loaded query={projects} failure="This project could not be loaded.">
        {(list) => {
          const project = list.find((entry) => entry.key === key)
          return project === undefined ? null : (
            <ClaudeSignIn key={key} project={project} announce={setStatus} />
          )
        }}
      </Loaded>
      <Loaded query={projects} failure="This project could not be loaded.">
        {(list) => {
          const project = list.find((entry) => entry.key === key)
          return project === undefined ? null : (
            <ProjectRuns key={key} projectKey={key} saved={project} announce={setStatus} />
          )
        }}
      </Loaded>
      <Hosted projectKey={key} />
    </main>
  )
}

const UNSET = 'unset'
const MACHINE = 'machine'
const ACCOUNT = 'account:'

/** Why a sign-in choice was not saved, naming the field. */
export function signInProblem(error: unknown): string {
  if (invalidField(error) === 'claude_account_id')
    return 'How Claude signs in: that account no longer exists. Choose another and save again.'
  return 'How Claude signs in: it could not be saved. Try again.'
}

/**
 * How the project's Claude Code processes sign in: an account of the board or this machine's
 * login. Shown on a local board only. A save that works says so in the status region and leaves
 * focus on the button; one that fails says so in an alert, which takes focus.
 */
export function ClaudeSignIn({
  project,
  announce,
}: {
  project: ProjectWithLinks
  announce: (text: string) => void
}) {
  const hosted = useMe()?.mode === 'hosted'
  const client = useQueryClient()
  const heading = useId()
  const accounts = useQuery({
    queryKey: ['claude-accounts'],
    queryFn: api.claudeAccounts,
    enabled: !hosted,
  })
  const saved =
    project.claude_signin === 'account' && project.claude_account !== null
      ? `${ACCOUNT}${project.claude_account.id}`
      : (project.claude_signin ?? UNSET)
  const [choice, setChoice] = useState(saved)
  const alert = useRef<HTMLDivElement>(null)
  const save = useMutation({
    mutationFn: () =>
      choice === MACHINE
        ? api.setClaudeSignIn(project.key, { claude_signin: 'machine' })
        : api.setClaudeSignIn(project.key, {
            claude_signin: 'account',
            claude_account_id: choice.slice(ACCOUNT.length),
          }),
    onMutate: () => announce(''),
    onSuccess: async () => {
      announce('Claude sign-in saved.')
      await client.invalidateQueries({ queryKey: ['projects'] })
    },
  })
  useEffect(() => {
    if (save.isError) alert.current?.focus()
  }, [save.isError])
  if (hosted) return null
  const list = accounts.data ?? []
  const named = list.find((account) => `${ACCOUNT}${account.id}` === choice)
  const hint =
    choice === UNSET
      ? "An account's token lasts one year. Accounts are made on the board's Settings page."
      : choice === MACHINE
        ? "Uses whatever the runner's machine is signed in to. An isolated run cannot use it."
        : named === undefined
          ? undefined
          : `Every Claude Code process of this project signs in with ${named.name}'s token. The machine's own login is not touched.`
  const isolated = project.run_limit > 1 && choice === MACHINE
  return (
    <section aria-labelledby={heading}>
      <h2 id={heading}>How Claude signs in</h2>
      {project.claude_signin === null && (
        <p className="note">Runs of this project block until you choose how Claude signs in.</p>
      )}
      {isolated && (
        <p className="note">
          An isolated run needs a Claude account. This project&apos;s Runs at once is{' '}
          {project.run_limit}, so its runs block until you choose one.
        </p>
      )}
      <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
        {save.isError ? signInProblem(save.error) : ''}
      </Notice>
      <form
        className="register"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          if (choice !== UNSET) save.mutate()
        }}
      >
        <Field label="How Claude signs in" hint={hint}>
          <Select value={choice} onChange={(e) => setChoice(e.target.value)}>
            {project.claude_signin === null && <option value={UNSET}>Not chosen</option>}
            <option value={MACHINE}>This machine&apos;s Claude login</option>
            {list.map((account) => (
              <option key={account.id} value={`${ACCOUNT}${account.id}`}>
                {`Account: ${account.name}`}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" variant="primary" busy={save.isPending}>
          Save sign-in
        </Button>
      </form>
      {list.length === 0 && accounts.isSuccess && (
        <p className="note">
          With no account yet, make one on the{' '}
          <Link to="/settings">board&apos;s Settings page</Link>.
        </p>
      )}
    </section>
  )
}

/** What the status line says once a member is removed. */
function removedMessage(email: string | null, failed: number): string {
  const runs =
    failed === 0
      ? 'No unfinished runs failed.'
      : failed === 1
        ? '1 unfinished run failed.'
        : `${failed} unfinished runs failed.`
  return `${email ?? 'The member'} was removed. ${runs}`
}

/** Members and per-user costs: shown only on a hosted board, where there are users. */
function Hosted({ projectKey }: { projectKey: string }) {
  const me = useMe()
  const client = useQueryClient()
  const hosted = me?.mode === 'hosted'
  const members = useQuery({
    queryKey: ['members', projectKey],
    queryFn: () => api.members(projectKey),
    enabled: hosted,
  })
  const costs = useQuery({
    queryKey: ['costs-by-user', projectKey],
    queryFn: () => api.costsByUser(projectKey),
    enabled: hosted,
  })
  const [error, setError] = useState<string>()
  const changed = () => client.invalidateQueries({ queryKey: ['members', projectKey] })
  const add = useMutation({
    mutationFn: (email: string) => api.addMember(projectKey, email),
    onSuccess: async () => {
      setError(undefined)
      await changed()
    },
    onError: (e) =>
      setError(
        e instanceof ApiError && e.status === 404
          ? 'That email has no account on this board.'
          : e instanceof ApiError && e.status === 409
            ? 'That person is already a member.'
            : 'The member could not be added. Try again.',
      ),
  })
  const { message, announce } = useAnnouncer()
  const [removing, setRemoving] = useState<Member>()
  const membersList = useRef<HTMLUListElement>(null)
  const removed = useRef(false)
  // Once the dialog is gone: until then focus stays inside it.
  useEffect(() => {
    if (removing === undefined && removed.current) {
      removed.current = false
      membersList.current?.focus()
    }
  }, [removing])
  const remove = useMutation({
    mutationFn: ({ member }: { member: Member; count: number }) =>
      api.removeMember(projectKey, member.user_id),
    onSuccess: async (_none, { member, count }) => {
      setError(undefined)
      await changed()
      removed.current = true
      setRemoving(undefined)
      announce(removedMessage(member.email, count))
    },
  })
  if (!hosted) return null
  return (
    <>
      <Notice className="announce">{message}</Notice>
      <Loaded query={members} failure="The members could not be loaded.">
        {(list) => (
          <MembersList
            members={list}
            isOwner={list.some((m) => m.user_id === me?.user.id && m.role === 'owner')}
            error={error}
            onAdd={(email) => add.mutate(email)}
            listRef={membersList}
            onRemove={(member) => {
              remove.reset()
              setRemoving(member)
            }}
          >
            <InvitationSection projectKey={projectKey} />
          </MembersList>
        )}
      </Loaded>
      {removing === undefined ? null : (
        <RemoveMemberDialog
          projectKey={projectKey}
          member={removing}
          busy={remove.isPending}
          failed={remove.isError}
          onCancel={() => setRemoving(undefined)}
          onConfirm={(count) => remove.mutate({ member: removing, count })}
        />
      )}
      <Loaded query={costs} failure="The costs could not be loaded.">
        {(list) => (
          <>
            <h2>Cost by person</h2>
            <table>
              <thead>
                <tr>
                  <th scope="col">Started by</th>
                  <th scope="col">Runs</th>
                  <th scope="col">Cost (USD)</th>
                </tr>
              </thead>
              <tbody>
                {list.map((entry) => (
                  <tr key={entry.user?.id ?? 'none'}>
                    <th scope="row">{entry.user?.email ?? 'Started by the board'}</th>
                    <td>{entry.runs}</td>
                    <td>
                      {entry.usd.toFixed(2)}
                      {entry.complete ? '' : ' (some models have no price)'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Loaded>
    </>
  )
}

/** Why a token was not saved; `field` marks the ones the field itself names. */
export function tokenProblem(error: unknown): { text: string; field: boolean } {
  const reason = error instanceof ApiError ? error.details?.reason : undefined
  if (reason === 'token_refused')
    return { text: 'GitHub refused this token for the repository.', field: true }
  if (invalidField(error) === 'token')
    return { text: 'Enter a token of up to 255 characters.', field: true }
  if (reason === 'no_secrets_key')
    return { text: 'This board has no SECRETS_KEY, so it cannot save a token.', field: false }
  if (error instanceof ApiError && error.code === 'gh_failed')
    return { text: 'GitHub did not answer. The token was not saved.', field: false }
  return { text: 'The token could not be saved. Try again.', field: false }
}

/**
 * The project's GitHub token: whether one is saved, never what it is. On a hosted board only the
 * project's owner is offered the field and buttons.
 */
function GithubToken({
  projectKey,
  saved,
  announce,
}: {
  projectKey: string
  saved: boolean
  announce: (text: string) => void
}) {
  const me = useMe()
  const client = useQueryClient()
  const members = useQuery({
    queryKey: ['members', projectKey],
    queryFn: () => api.members(projectKey),
    enabled: me?.mode === 'hosted',
  })
  const owner =
    me?.mode !== 'hosted' ||
    (members.data ?? []).some((m) => m.user_id === me.user.id && m.role === 'owner')
  const [token, setToken] = useState('')
  const [fieldError, setFieldError] = useState<string>()
  const field = useRef<HTMLInputElement>(null)
  const refresh = () => client.invalidateQueries({ queryKey: ['projects'] })
  const refused = (text: string) => {
    setFieldError(text)
    field.current?.focus()
    announce(text)
  }
  const save = useMutation({
    mutationFn: (given: string) => api.saveGithubToken(projectKey, given),
    onMutate: () => {
      setFieldError(undefined)
      announce('')
    },
    onSuccess: async () => {
      setToken('')
      await refresh()
      announce('GitHub token saved.')
    },
    onError: (error) => {
      const problem = tokenProblem(error)
      if (problem.field) refused(problem.text)
      else announce(problem.text)
    },
  })
  const remove = useMutation({
    mutationFn: () => api.removeGithubToken(projectKey),
    onMutate: () => {
      setFieldError(undefined)
      announce('')
    },
    onSuccess: async () => {
      await refresh()
      announce('GitHub token removed.')
    },
    onError: () => announce('The token could not be removed. Try again.'),
  })
  return (
    <>
      <h2>GitHub token</h2>
      <p>{saved ? 'A token is saved.' : 'No token is saved.'}</p>
      {owner && (
        <form
          className="register"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            if (token.trim() === '') refused('Enter a token.')
            else save.mutate(token.trim())
          }}
        >
          <Field label="GitHub token" error={fieldError}>
            <Input
              ref={field}
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </Field>
          <Button type="submit" variant="primary" busy={save.isPending}>
            Save token
          </Button>
          <Button type="button" busy={remove.isPending} onClick={() => remove.mutate()}>
            Remove token
          </Button>
        </form>
      )}
    </>
  )
}

/** Why a timeout was not saved, naming what was sent. */
export function timeoutProblem(error: unknown, sent: string): string {
  if (invalidField(error) === 'test_timeout_seconds')
    return `${sent} is not a number of seconds. Enter a whole number from 1 to 86400.`
  return 'The command timeout could not be saved. Try again.'
}

/**
 * How long the project's setup and test commands may run. A save that works says so in the page's
 * status region and leaves focus on the button; one that fails says so in an alert, which takes
 * focus.
 */
export function CommandTimeout({
  projectKey,
  saved,
  announce,
}: {
  projectKey: string
  saved: number
  announce: (text: string) => void
}) {
  const client = useQueryClient()
  const heading = useId()
  const [seconds, setSeconds] = useState(String(saved))
  const alert = useRef<HTMLDivElement>(null)
  const save = useMutation({
    mutationFn: (sent: string) => api.setTestTimeout(projectKey, Number(sent)),
    onMutate: () => announce(''),
    onSuccess: async () => {
      announce('Command timeout saved.')
      await client.invalidateQueries({ queryKey: ['projects'] })
    },
  })
  useEffect(() => {
    if (save.isError) alert.current?.focus()
  }, [save.isError])
  return (
    <section aria-labelledby={heading}>
      <h2 id={heading}>Command timeout</h2>
      <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
        {save.isError ? timeoutProblem(save.error, save.variables) : ''}
      </Notice>
      <form
        className="register"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          save.mutate(seconds)
        }}
      >
        <Field
          label="Timeout (seconds)"
          hint="How long this project's setup command or a test command may run before it is ended. The default is 1800 (30 minutes)."
        >
          <Input
            type="number"
            min={1}
            max={86400}
            value={seconds}
            onChange={(e) => setSeconds(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" busy={save.isPending}>
          Save timeout
        </Button>
      </form>
    </section>
  )
}

export const BATCH_SUGGEST_OPTIONS: readonly { value: BatchSuggest; label: string }[] = [
  { value: 'whole', label: 'The whole batch in one help' },
  { value: 'one', label: 'One question at a time' },
]
export const BATCH_SUGGEST_FAILED = 'The setting could not be saved. Try again.'

/** The status line after a save: the chosen radio's label. */
export function batchSuggestSaved(value: BatchSuggest): string {
  const label = BATCH_SUGGEST_OPTIONS.find((option) => option.value === value)?.label ?? value
  return `Batch suggestions saved: ${label}.`
}

/**
 * How a batch of questions is suggested: the radios save nothing; the button does. A save that
 * works says so in the page's status region and leaves focus on the button; one that fails says
 * so in an alert, which takes focus.
 */
export function BatchSuggestions({
  projectKey,
  saved,
  announce,
}: {
  projectKey: string
  saved: BatchSuggest
  announce: (text: string) => void
}) {
  const client = useQueryClient()
  const [value, setValue] = useState<BatchSuggest>(saved)
  const alert = useRef<HTMLDivElement>(null)
  const save = useMutation({
    mutationFn: (chosen: BatchSuggest) => api.setBatchSuggest(projectKey, chosen),
    onSuccess: async (_project, chosen) => {
      announce(batchSuggestSaved(chosen))
      await client.invalidateQueries({ queryKey: ['projects'] })
    },
  })
  useEffect(() => {
    if (save.isError) alert.current?.focus()
  }, [save.isError])
  return (
    <>
      <h2>Batch suggestions</h2>
      <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
        {save.isError ? BATCH_SUGGEST_FAILED : ''}
      </Notice>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          save.mutate(value)
        }}
      >
        <RadioGroup
          label="How a batch of questions is suggested"
          value={value}
          onChange={(chosen) => setValue(chosen as BatchSuggest)}
        >
          {BATCH_SUGGEST_OPTIONS.map((option) => (
            <Radio key={option.value} value={option.value}>
              {option.label}
            </Radio>
          ))}
        </RadioGroup>
        <Button type="submit" variant="primary" busy={save.isPending}>
          Save batch suggestions
        </Button>
      </form>
    </>
  )
}

/** Which control gets focus once the list has been drawn again. */
type Landing = { to: 'edit'; id: string } | { to: 'list' } | { to: 'name' }

function TestCommands({
  projectKey,
  list,
  announce,
}: {
  projectKey: string
  list: TestCommand[]
  announce: (text: string) => void
}) {
  const client = useQueryClient()
  const refresh = () => client.invalidateQueries({ queryKey: testCommandsKey(projectKey) })
  const [editing, setEditing] = useState<string | undefined>()
  const [landing, setLanding] = useState<Landing | undefined>()
  const listBox = useRef<HTMLUListElement>(null)
  const listAlert = useRef<HTMLDivElement>(null)
  const addAlert = useRef<HTMLDivElement>(null)
  const editButtons = useRef(new Map<string, HTMLButtonElement>())
  const addName = useRef<HTMLInputElement>(null)
  const addCommand = useRef<HTMLInputElement>(null)
  const editName = useRef<HTMLInputElement>(null)
  const editCommand = useRef<HTMLInputElement>(null)
  const [form, setForm] = useState({ name: '', command: '' })
  const [draft, setDraft] = useState({ name: '', command: '' })

  const add = useMutation({
    mutationFn: () => api.addTestCommand(projectKey, form),
    onSuccess: async (added) => {
      await refresh()
      announce(`${added.name} added.`)
      setForm({ name: '', command: '' })
      setLanding({ to: 'name' })
    },
  })
  const edit = useMutation({
    mutationFn: (id: string) => api.updateTestCommand(projectKey, id, draft),
    onSuccess: async (saved) => {
      await refresh()
      announce(`${saved.name} saved.`)
      setEditing(undefined)
      setLanding({ to: 'edit', id: saved.id })
    },
  })
  const makeDefault = useMutation({
    mutationFn: (command: TestCommand) =>
      api.updateTestCommand(projectKey, command.id, { is_default: true }),
    onSuccess: async (made) => {
      await refresh()
      announce(`${made.name} is now the default.`)
      setLanding({ to: 'edit', id: made.id })
    },
  })
  const remove = useMutation({
    mutationFn: (command: TestCommand) => api.removeTestCommand(projectKey, command.id),
    onSuccess: async (_none, command) => {
      await refresh()
      announce(`${command.name} removed. Tasks that chose it now use the default.`)
      setLanding({ to: 'list' })
    },
  })

  // Focus moves once the list shows the outcome, so the control it lands on exists.
  useEffect(() => {
    if (landing === undefined) return
    if (landing.to === 'name') addName.current?.focus()
    else if (landing.to === 'list') listBox.current?.focus()
    else editButtons.current.get(landing.id)?.focus()
  }, [landing])

  useEffect(() => {
    if (editing !== undefined) editName.current?.focus()
  }, [editing])

  const addField = invalidField(add.error)
  const editField = invalidField(edit.error)
  const addNamed = addField === 'name' || addField === 'command'
  const editNamed = editField === 'name' || editField === 'command'
  const listMessage = remove.isError
    ? REMOVE_FAILED
    : (edit.isError && !editNamed) || makeDefault.isError
      ? SAVE_FAILED
      : ''

  // A refusal moves focus to the field it names, which carries the reason; any other failure
  // moves it to the alert that now holds the message.
  useEffect(() => {
    if (add.error === null) return
    if (addField === 'name') addName.current?.focus()
    else if (addField === 'command') addCommand.current?.focus()
    else addAlert.current?.focus()
  }, [add.error, addField])
  useEffect(() => {
    if (edit.error === null) return
    if (editField === 'name') editName.current?.focus()
    else if (editField === 'command') editCommand.current?.focus()
    else listAlert.current?.focus()
  }, [edit.error, editField])
  useEffect(() => {
    if (makeDefault.error !== null || remove.error !== null) listAlert.current?.focus()
  }, [makeDefault.error, remove.error])

  return (
    <>
      <h2>Test commands</h2>
      <Notice tone="danger" className="announce" ref={listAlert} tabIndex={-1}>
        {listMessage}
      </Notice>
      <ul
        className="projects"
        aria-label={`Test commands of ${projectKey}`}
        ref={listBox}
        tabIndex={-1}
      >
        {list.map((command) =>
          editing === command.id ? (
            <li key={command.id}>
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  edit.mutate(command.id)
                }}
              >
                <Field
                  label={`Name of ${command.name}`}
                  error={editField === 'name' ? NAME_PROBLEM : undefined}
                >
                  <Input
                    ref={editName}
                    value={draft.name}
                    autoComplete="off"
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </Field>
                <Field
                  label={`Command of ${command.name}`}
                  error={
                    editField === 'command'
                      ? commandProblem(edit.error, COMMAND_PROBLEM)
                      : undefined
                  }
                >
                  <Input
                    ref={editCommand}
                    value={draft.command}
                    autoComplete="off"
                    onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                  />
                </Field>
                <Button type="submit" variant="primary" busy={edit.isPending}>
                  Save
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    setEditing(undefined)
                    setLanding({ to: 'edit', id: command.id })
                  }}
                >
                  Cancel
                </Button>
              </form>
            </li>
          ) : (
            <li key={command.id}>
              <span>{command.name}</span>
              <span className="muted">{command.command}</span>
              {command.is_default && <span>Default</span>}
              <Button
                type="button"
                ref={(node) => {
                  if (node) editButtons.current.set(command.id, node)
                  else editButtons.current.delete(command.id)
                }}
                onClick={() => {
                  edit.reset()
                  setDraft({ name: command.name, command: command.command })
                  setEditing(command.id)
                }}
              >
                {`Edit ${command.name}`}
              </Button>
              {!command.is_default && (
                <>
                  <Button
                    type="button"
                    busy={makeDefault.isPending && makeDefault.variables?.id === command.id}
                    onClick={() => makeDefault.mutate(command)}
                  >
                    {`Make ${command.name} the default`}
                  </Button>
                  <Button
                    type="button"
                    busy={remove.isPending && remove.variables?.id === command.id}
                    onClick={() => remove.mutate(command)}
                  >
                    {`Remove ${command.name}`}
                  </Button>
                </>
              )}
            </li>
          ),
        )}
      </ul>

      <h2>Add a test command</h2>
      <form
        className="register"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          add.mutate()
        }}
      >
        <Field label="Name" error={addField === 'name' ? NAME_PROBLEM : undefined}>
          <Input
            ref={addName}
            value={form.name}
            autoComplete="off"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </Field>
        <Field
          label="Command"
          error={addField === 'command' ? commandProblem(add.error, COMMAND_PROBLEM) : undefined}
        >
          <Input
            ref={addCommand}
            value={form.command}
            autoComplete="off"
            onChange={(e) => setForm({ ...form, command: e.target.value })}
          />
        </Field>
        <Notice tone="danger" className="announce" ref={addAlert} tabIndex={-1}>
          {add.isError && !addNamed ? SAVE_FAILED : ''}
        </Notice>
        <Button type="submit" variant="primary" busy={add.isPending}>
          Add command
        </Button>
      </form>
    </>
  )
}
