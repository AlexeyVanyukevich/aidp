import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button, Field, Input, Notice } from '@zellige/react'
import { api, ApiError } from '../api'
import { usePage } from '../page'
import type { Me } from '../types'
import { ProviderButtons, useProviders } from './ProviderButtons'

export const INVALID_LINK = 'This invitation link is not valid or has expired.'
export const TRY_LATER = 'Too many attempts. Try again later.'

/** The token the link carries in its fragment; undefined when there is none. */
export function inviteToken(hash: string): string | undefined {
  const token = hash.replace(/^#/, '')
  return token === '' ? undefined : token
}

/** The page's words for a failed attempt. */
export function inviteError(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) return TRY_LATER
  if (error instanceof ApiError && error.status === 400) return 'Use at least 12 characters.'
  return INVALID_LINK
}

export function InviteForm({
  onSubmit,
  error,
  busy,
}: {
  onSubmit: (password: string) => void
  error: string | undefined
  busy: boolean
}) {
  const [password, setPassword] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onSubmit(password)
  }
  return (
    <form className="register" onSubmit={submit}>
      <Field label="Password" hint="At least 12 characters.">
        <Input
          name="password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Notice tone="danger" className="announce">
        {error ?? ''}
      </Notice>
      <Button type="submit" variant="primary" busy={busy}>
        Join
      </Button>
    </form>
  )
}

/** For a signed-out visitor at `/invite#<token>`; `onJoined` gets the new session's user. */
export function InviteAccept({ onJoined }: { onJoined: (me: Me) => void }) {
  const heading = usePage('Join the board', 'invite')
  const [token] = useState(() => inviteToken(window.location.hash))
  const [missing, setMissing] = useState(false)
  const { providers } = useProviders()
  const accept = useMutation({
    mutationFn: (password: string) => api.acceptInvitation(token ?? '', password),
    onSuccess: onJoined,
  })
  return (
    <main className="page">
      <h1 ref={heading} tabIndex={-1}>
        Join the board
      </h1>
      {providers !== undefined && !providers.password ? (
        <>
          <p>Sign in to create your account and join the project.</p>
          <ProviderButtons
            providers={providers}
            {...(token === undefined ? {} : { invitation: token })}
          />
        </>
      ) : (
        <>
          <p>Choose a password to create your account and join the project.</p>
          <InviteForm
            busy={accept.isPending}
            error={missing ? INVALID_LINK : accept.isError ? inviteError(accept.error) : undefined}
            onSubmit={(password) => {
              if (token === undefined) setMissing(true)
              else accept.mutate(password)
            }}
          />
        </>
      )}
    </main>
  )
}
