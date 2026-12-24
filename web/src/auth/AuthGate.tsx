import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Button, Loading, Notice } from '@zellige/react'
import { api, ApiError, UNAUTHORIZED } from '../api'
import { readRedirectMarker, usePage } from '../page'
import type { Me } from '../types'
import { ChangePasswordForm, SignInForm } from './Forms'
import { InviteAccept } from './InviteAccept'
import { ProviderButtons, useProviders } from './ProviderButtons'

const SignedIn = createContext<Me | undefined>(undefined)

/** Who is signed in; undefined before the gate has let the app through. */
export const useMe = (): Me | undefined => useContext(SignedIn)

const ME_KEY = ['me']

/** Forgets what the last user saw, so the next one never sees it; keeps who is signed in. */
function dropBoardData(client: QueryClient): void {
  client.removeQueries({ predicate: (query) => query.queryKey[0] !== ME_KEY[0] })
}

/**
 * Shows the sign-in screen, or the change-password screen, until the board may be used. In
 * `local` mode `/api/auth/me` answers at once and nothing here shows. While a one-time password
 * is unchanged the app is not mounted, so it calls no other route and opens no stream.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  // Read before anything renders: a provider sign-in came back to `/?signed_in=1` or `/?sign_in=failed`.
  const [marker] = useState(readRedirectMarker)
  // `/invite` is not a route of the app: this screen takes it, then the path becomes `/`.
  const [invitePage, setInvitePage] = useState(() => window.location.pathname === '/invite')
  const me = useQuery({
    queryKey: ME_KEY,
    queryFn: api.me,
    retry: false,
    staleTime: Infinity,
  })

  useEffect(() => {
    const lost = () => {
      // Back to not knowing who is signed in: the query asks again, and a 401 shows sign-in.
      void client.resetQueries({ queryKey: ME_KEY })
    }
    window.addEventListener(UNAUTHORIZED, lost)
    return () => window.removeEventListener(UNAUTHORIZED, lost)
  }, [client])

  if (me.data !== undefined) {
    if (invitePage) {
      // Before the app mounts, so its router starts at `/`; this also drops the token's fragment.
      setInvitePage(false)
      window.history.replaceState(null, '', '/')
    }
    if (me.data.user.must_change_password) return <ChangePasswordScreen />
    return <SignedIn.Provider value={me.data}>{children}</SignedIn.Provider>
  }
  if (me.error instanceof ApiError && me.error.status === 401) {
    if (!invitePage) return <SignInScreen failed={marker === 'sign_in_failed'} />
    return (
      <InviteAccept
        onJoined={(joined) => {
          dropBoardData(client)
          client.setQueryData(ME_KEY, joined)
        }}
      />
    )
  }
  if (me.isError) return <p role="alert">The board could not be reached. Reload to try again.</p>
  return <Loading />
}

export const REFUSED = 'That account cannot sign in here.'

function SignInScreen({ failed }: { failed: boolean }) {
  const client = useQueryClient()
  const heading = usePage('Sign in', 'sign-in')
  const { providers, failed: unknown } = useProviders()
  // The live region is in the page first; the message is written into it afterwards.
  const [refused, setRefused] = useState('')
  useEffect(() => {
    if (!failed) return undefined
    const timer = setTimeout(() => setRefused(REFUSED), 0)
    return () => clearTimeout(timer)
  }, [failed])
  const signIn = useMutation({
    mutationFn: (v: { email: string; password: string }) => api.signIn(v.email, v.password),
    onSuccess: (me) => {
      dropBoardData(client)
      client.setQueryData(ME_KEY, me)
    },
  })
  return (
    <main className="page">
      <h1 ref={heading} tabIndex={-1}>
        Sign in
      </h1>
      <Notice tone="danger" className="announce">
        {refused}
      </Notice>
      {providers === undefined && !unknown ? (
        <Loading />
      ) : providers !== undefined && !providers.password ? (
        <ProviderButtons providers={providers} />
      ) : (
        <SignInForm
          busy={signIn.isPending}
          error={signIn.isError ? 'That email and password do not match.' : undefined}
          onSubmit={(email, password) => signIn.mutate({ email, password })}
        />
      )}
    </main>
  )
}

function ChangePasswordScreen() {
  const client = useQueryClient()
  const heading = usePage('Change your password', 'change-password')
  const change = useMutation({
    mutationFn: (v: { current: string; next: string }) => api.changePassword(v.current, v.next),
    onSuccess: () => client.invalidateQueries({ queryKey: ME_KEY }),
  })
  return (
    <main className="page">
      <h1 ref={heading} tabIndex={-1}>
        Change your password
      </h1>
      <p>Your password was set for you. Choose your own before you go on.</p>
      <ChangePasswordForm
        busy={change.isPending}
        error={
          change.isError
            ? 'The password was not changed. Check the current one and use at least 12 characters.'
            : undefined
        }
        onSubmit={(current, next) => change.mutate({ current, next })}
      />
    </main>
  )
}

/** The signed-in user's email and a Sign out button; nothing in `local` mode. */
export function SessionControl() {
  const me = useMe()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  if (me === undefined || me.mode === 'local') return null
  const out = async () => {
    setBusy(true)
    try {
      await api.signOut()
    } finally {
      dropBoardData(client)
      setBusy(false)
      window.dispatchEvent(new Event(UNAUTHORIZED))
    }
  }
  return (
    <span className="session">
      <span>{me.user.email}</span>
      <Button type="button" busy={busy} onClick={() => void out()}>
        Sign out
      </Button>
    </span>
  )
}
