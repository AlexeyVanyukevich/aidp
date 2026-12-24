import { createHash, randomBytes } from 'node:crypto'

/** The cookie that carries a sign-in attempt from `start` to the provider's callback. */
export const LOGIN_COOKIE = 'board_login'
export const LOGIN_MINUTES = 10

export type ProviderName = 'oidc' | 'github'

/** What `start` remembers for the callback. Never leaves the person's own browser. */
export interface LoginState {
  provider: ProviderName
  state: string
  verifier: string
  nonce: string
  invitation?: string
}

const random = (): string => randomBytes(32).toString('base64url')

export const newState = random
export const newNonce = random

/** A PKCE verifier and its S256 challenge. */
export function newPkce(): { verifier: string; challenge: string } {
  const verifier = random()
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function encodeLogin(login: LoginState): string {
  return Buffer.from(JSON.stringify(login)).toString('base64url')
}

/** The login state a `Cookie` header holds, or undefined when absent or malformed. */
export function readLogin(cookieHeader: string | undefined): LoginState | undefined {
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name !== LOGIN_COOKIE || value.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(Buffer.from(value.join('='), 'base64url').toString())
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const { provider, state, verifier, nonce, invitation } = parsed as Record<string, unknown>
      if (
        (provider !== 'oidc' && provider !== 'github') ||
        typeof state !== 'string' ||
        typeof verifier !== 'string' ||
        typeof nonce !== 'string'
      ) {
        return undefined
      }
      return {
        provider,
        state,
        verifier,
        nonce,
        ...(typeof invitation === 'string' ? { invitation } : {}),
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

/** The `Set-Cookie` line that stores (or, with no value, clears) the login state. */
export function loginCookie(value: string | undefined, secure: boolean): string {
  const age = value === undefined ? 0 : LOGIN_MINUTES * 60
  return `${LOGIN_COOKIE}=${value ?? ''}; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=${age}${secure ? '; Secure' : ''}`
}

export function redirectUri(publicUrl: string, provider: ProviderName): string {
  return `${publicUrl.replace(/\/+$/, '')}/api/auth/${provider}/callback`
}

/** GitHub's authorization address for a sign-in attempt. */
export function githubAuthorizeUrl(
  base: string,
  options: { clientId: string; redirect: string; state: string; challenge: string },
): string {
  const url = new URL(`${base.replace(/\/+$/, '')}/login/oauth/authorize`)
  url.searchParams.set('client_id', options.clientId)
  url.searchParams.set('redirect_uri', options.redirect)
  url.searchParams.set('state', options.state)
  url.searchParams.set('scope', 'read:user user:email')
  url.searchParams.set('code_challenge', options.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.href
}

/** The verified email GitHub vouches for: the primary one, with `verified` true. */
export function primaryVerifiedEmail(emails: unknown): string | undefined {
  if (!Array.isArray(emails)) return undefined
  for (const entry of emails as unknown[]) {
    const e = entry as { email?: unknown; primary?: unknown; verified?: unknown }
    if (e.primary === true && e.verified === true && typeof e.email === 'string') return e.email
  }
  return undefined
}
