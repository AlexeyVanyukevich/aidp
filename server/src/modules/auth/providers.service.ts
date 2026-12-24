import * as client from 'openid-client'
import type { Kysely } from 'kysely'
import type { Config } from '../../config.js'
import type { Database } from '../../db/schema.js'
import { hashToken } from '../../shared/tokens.js'
import type { AuthService } from './auth.service.js'
import {
  githubAuthorizeUrl,
  newNonce,
  newPkce,
  newState,
  primaryVerifiedEmail,
  redirectUri,
  type LoginState,
  type ProviderName,
} from './providers.js'

/** A person the provider vouches for. */
interface Vouched {
  provider: string
  subject: string
  email: string
}

export class ProviderService {
  private discovered: Promise<client.Configuration> | undefined

  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date,
    private readonly auth: AuthService,
    private readonly config: Config,
  ) {}

  /** Whether the password forms are in use: only while no provider is configured. */
  configured(): boolean {
    return this.config.oidc !== undefined || this.config.github !== undefined
  }

  available(): { password: boolean; oidc: { name: string } | null; github: boolean } {
    return {
      password: !this.configured(),
      oidc: this.config.oidc === undefined ? null : { name: this.config.oidc.name },
      github: this.config.github !== undefined,
    }
  }

  has(provider: ProviderName): boolean {
    return provider === 'oidc' ? this.config.oidc !== undefined : this.config.github !== undefined
  }

  private base(): string {
    return this.config.publicUrl ?? ''
  }

  private oidcConfig(): Promise<client.Configuration> {
    const oidc = this.config.oidc
    if (oidc === undefined) return Promise.reject(new Error('no OpenID Connect provider'))
    if (this.discovered === undefined) {
      const issuer = new URL(oidc.issuer)
      const attempt = client.discovery(
        issuer,
        oidc.clientId,
        oidc.clientSecret,
        undefined,
        issuer.protocol === 'http:' ? { execute: [client.allowInsecureRequests] } : {},
      )
      // A failed discovery is tried again by the next sign-in.
      attempt.catch(() => {
        this.discovered = undefined
      })
      this.discovered = attempt
    }
    return this.discovered
  }

  /** The provider's authorization address, and the state the callback will need. */
  async start(
    provider: ProviderName,
    invitation?: string,
  ): Promise<{ url: string; login: LoginState }> {
    const { verifier, challenge } = newPkce()
    const state = newState()
    const nonce = newNonce()
    const login: LoginState = {
      provider,
      state,
      verifier,
      nonce,
      ...(invitation === undefined || invitation === '' ? {} : { invitation }),
    }
    if (provider === 'github') {
      const github = this.config.github!
      return {
        login,
        url: githubAuthorizeUrl(github.url, {
          clientId: github.clientId,
          redirect: redirectUri(this.base(), 'github'),
          state,
          challenge,
        }),
      }
    }
    const url = client.buildAuthorizationUrl(await this.oidcConfig(), {
      redirect_uri: redirectUri(this.base(), 'oidc'),
      scope: 'openid email',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    return { login, url: url.href }
  }

  /** The user a callback signs in, with a new session token; null for every kind of failure. */
  async finish(
    provider: ProviderName,
    query: URLSearchParams,
    login: LoginState | undefined,
  ): Promise<string | null> {
    try {
      if (login === undefined || login.provider !== provider) return null
      if (query.get('state') !== login.state) return null
      const vouched =
        provider === 'oidc'
          ? await this.oidcVouched(query, login)
          : await this.githubVouched(query, login)
      if (vouched === null) return null
      const userId = await this.resolve(vouched, login.invitation)
      if (userId === null) return null
      const { token } = await this.auth.createSession(this.db, userId)
      return token
    } catch {
      return null
    }
  }

  private async oidcVouched(query: URLSearchParams, login: LoginState): Promise<Vouched | null> {
    const oidc = this.config.oidc!
    const redirect = new URL(redirectUri(this.base(), 'oidc'))
    redirect.search = query.toString()
    const tokens = await client.authorizationCodeGrant(await this.oidcConfig(), redirect, {
      pkceCodeVerifier: login.verifier,
      expectedState: login.state,
      expectedNonce: login.nonce,
      idTokenExpected: true,
    })
    const claims = tokens.claims()
    if (claims === undefined) return null
    const email = claims['email']
    if (claims['email_verified'] !== true || typeof email !== 'string' || email === '') return null
    return { provider: `oidc:${oidc.issuer}`, subject: claims.sub, email }
  }

  private async githubVouched(query: URLSearchParams, login: LoginState): Promise<Vouched | null> {
    const github = this.config.github!
    const code = query.get('code')
    if (code === null || code === '') return null
    const tokenResponse = await fetch(`${github.url}/login/oauth/access_token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: github.clientId,
        client_secret: github.clientSecret,
        code,
        redirect_uri: redirectUri(this.base(), 'github'),
        code_verifier: login.verifier,
      }),
    })
    if (!tokenResponse.ok) return null
    const accessToken = ((await tokenResponse.json()) as { access_token?: unknown }).access_token
    if (typeof accessToken !== 'string' || accessToken === '') return null
    const api = (this.config.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
    const headers = {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
    }
    const [user, emails] = await Promise.all([
      fetch(`${api}/user`, { headers }),
      fetch(`${api}/user/emails`, { headers }),
    ])
    if (!user.ok || !emails.ok) return null
    const id = ((await user.json()) as { id?: unknown }).id
    const email = primaryVerifiedEmail(await emails.json())
    if ((typeof id !== 'number' && typeof id !== 'string') || email === undefined) return null
    return { provider: 'github', subject: String(id), email }
  }

  /**
   * Who a vouched person is, in this order, and never a stranger: a linked identity; an
   * invitation for exactly this email, which makes the account; an account with this email, which
   * the identity is linked to. Anything else is refused.
   */
  private async resolve(who: Vouched, invitation: string | undefined): Promise<string | null> {
    const email = who.email.trim()
    const lower = email.toLowerCase()
    return this.db.transaction().execute(async (trx) => {
      const linked = await trx
        .selectFrom('user_identities')
        .select(['id', 'user_id'])
        .where('provider', '=', who.provider)
        .where('subject', '=', who.subject)
        .executeTakeFirst()
      if (linked !== undefined) {
        await trx
          .updateTable('user_identities')
          .set({ email })
          .where('id', '=', linked.id)
          .execute()
        return linked.user_id
      }
      const account = await trx
        .selectFrom('users')
        .select(['id', 'must_change_password'])
        .where((eb) => eb(eb.fn('lower', ['email']), '=', lower))
        .where('is_builtin', '=', false)
        .executeTakeFirst()
      if (account === undefined && invitation !== undefined) {
        const claimed = await trx
          .deleteFrom('invitations')
          .where('token_hash', '=', hashToken(invitation))
          .where('expires_at', '>', this.clock())
          .where((eb) => eb(eb.fn('lower', ['email']), '=', lower))
          .returning(['project_id', 'email'])
          .executeTakeFirst()
        if (claimed !== undefined) {
          const user = await trx
            .insertInto('users')
            .values({ email: claimed.email, password_hash: null, must_change_password: false })
            .returning('id')
            .executeTakeFirstOrThrow()
          await trx
            .insertInto('project_members')
            .values({ project_id: claimed.project_id, user_id: user.id, role: 'member' })
            .execute()
          await this.link(trx, user.id, who, email)
          return user.id
        }
      }
      if (account === undefined) return null
      await this.link(trx, account.id, who, email)
      // A one-time password no longer applies: this person now signs in at the provider.
      if (account.must_change_password) {
        await trx
          .updateTable('users')
          .set({ must_change_password: false })
          .where('id', '=', account.id)
          .execute()
      }
      return account.id
    })
  }

  private async link(
    trx: Kysely<Database>,
    userId: string,
    who: Vouched,
    email: string,
  ): Promise<void> {
    await trx
      .insertInto('user_identities')
      .values({ user_id: userId, provider: who.provider, subject: who.subject, email })
      .execute()
  }
}
