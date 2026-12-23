import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Field, Input, Notice } from '@zellige/react'
import { api, ApiError, type Invitation } from '../api'

/** The page that takes the person in; the token is in the fragment, never in the path or query. */
export function inviteLink(origin: string, token: string): string {
  return `${origin}/invite#${token}`
}

/** The owner's form for a person with no account, the link shown once, and the pending list. */
export function InvitationForm({
  onCreate,
  onCopy,
  onRevoke,
  link,
  pending,
  busy,
  status,
  error,
}: {
  onCreate: (email: string) => void
  onCopy: () => void
  onRevoke: (invitation: Invitation) => void
  /** Shown once, right after it is made. */
  link: string | undefined
  pending: Invitation[]
  busy: boolean
  /** What the live region announces: the link was made, or copied. */
  status: string
  error: string | undefined
}) {
  const [email, setEmail] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onCreate(email)
    setEmail('')
  }
  return (
    <>
      <h3>Invite a person</h3>
      <Notice className="announce">{status}</Notice>
      <Notice tone="danger" className="announce">
        {error ?? ''}
      </Notice>
      <form className="register" onSubmit={submit}>
        <Field
          label="Email of the person to invite"
          hint="They set their own password and join this project. The link works once, for 7 days."
        >
          <Input
            name="invite-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" busy={busy}>
          Create invitation link
        </Button>
      </form>
      {link === undefined ? null : (
        <div className="register">
          <Field label="Invitation link" hint="Shown once. Copy it and send it to the person.">
            <Input name="invite-link" value={link} readOnly onFocus={(e) => e.target.select()} />
          </Field>
          <Button type="button" onClick={onCopy}>
            Copy
          </Button>
        </div>
      )}
      {pending.length === 0 ? null : (
        <>
          <h3>Pending invitations</h3>
          <ul className="projects">
            {pending.map((invitation) => (
              <li key={invitation.id}>
                {invitation.email} (expires {new Date(invitation.expires_at).toLocaleDateString()})
                <Button type="button" onClick={() => onRevoke(invitation)}>
                  {`Revoke ${invitation.email}`}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  )
}

/** Wires the form to the board. */
export function InvitationSection({ projectKey }: { projectKey: string }) {
  const client = useQueryClient()
  const pendingKey = ['invitations', projectKey]
  const pending = useQuery({ queryKey: pendingKey, queryFn: () => api.invitations(projectKey) })
  const [link, setLink] = useState<string>()
  const [status, setStatus] = useState('')
  const [error, setError] = useState<string>()
  const create = useMutation({
    mutationFn: (email: string) => api.createInvitation(projectKey, email),
    onSuccess: async (made) => {
      setError(undefined)
      setLink(inviteLink(window.location.origin, made.token))
      setStatus(`Invitation link for ${made.email} created. Copy it now: it is shown once.`)
      await client.invalidateQueries({ queryKey: pendingKey })
    },
    onError: (e) => {
      setLink(undefined)
      setStatus('')
      setError(
        e instanceof ApiError && e.status === 409
          ? 'That email already has an account. Add that person as a member instead.'
          : e instanceof ApiError && e.status === 400
            ? 'Enter a valid email address.'
            : 'The invitation could not be created. Try again.',
      )
    },
  })
  const revoke = useMutation({
    mutationFn: (invitation: Invitation) => api.revokeInvitation(projectKey, invitation.id),
    onSuccess: async (_none, invitation) => {
      setError(undefined)
      setStatus(`Invitation for ${invitation.email} revoked.`)
      await client.invalidateQueries({ queryKey: pendingKey })
    },
    onError: () => setError('The invitation could not be revoked. Try again.'),
  })
  const copy = async () => {
    if (link === undefined) return
    try {
      await navigator.clipboard.writeText(link)
      setStatus('Invitation link copied.')
    } catch {
      setStatus('The link could not be copied. Select it and copy it by hand.')
    }
  }
  return (
    <InvitationForm
      onCreate={(email) => create.mutate(email)}
      onCopy={() => void copy()}
      onRevoke={(invitation) => revoke.mutate(invitation)}
      link={link}
      pending={pending.data ?? []}
      busy={create.isPending}
      status={status}
      error={error}
    />
  )
}
