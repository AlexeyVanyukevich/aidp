import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Notice } from '@zellige/react'
import { api } from '../api'
import type { Providers } from '../types'

/** How this board lets a signed-out person in; undefined while it is not known yet. */
export function useProviders(): { providers: Providers | undefined; failed: boolean } {
  const query = useQuery({
    queryKey: ['providers'],
    queryFn: api.providers,
    retry: false,
    staleTime: Infinity,
  })
  return { providers: query.data, failed: query.isError }
}

/**
 * One button per provider. Each asks the board for the provider's address, with the invitation
 * token in the body when there is one, then leaves for it.
 */
export function ProviderButtons({
  providers,
  invitation,
}: {
  providers: Providers
  invitation?: string
}) {
  const [busy, setBusy] = useState<'oidc' | 'github' | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const go = async (provider: 'oidc' | 'github') => {
    setBusy(provider)
    setFailed(false)
    try {
      const { url } = await api.startProvider(provider, invitation)
      window.location.assign(url)
    } catch {
      setBusy(undefined)
      setFailed(true)
    }
  }
  return (
    <div className="providers">
      {providers.oidc !== null && (
        <Button
          type="button"
          variant="primary"
          busy={busy === 'oidc'}
          onClick={() => void go('oidc')}
        >
          {`Sign in with ${providers.oidc.name}`}
        </Button>
      )}
      {providers.github && (
        <Button
          type="button"
          variant="primary"
          busy={busy === 'github'}
          onClick={() => void go('github')}
        >
          Sign in with GitHub
        </Button>
      )}
      <Notice tone="danger" className="announce">
        {failed ? 'Sign-in could not be started. Try again.' : ''}
      </Notice>
    </div>
  )
}
