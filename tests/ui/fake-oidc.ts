// Stands in for an OpenID Connect provider and for GitHub's OAuth pages and REST API, for the
// journey that signs in through a provider. One local server answers both; neither reaches the
// internet. Its authorize pages vouch at once for one account and send the browser back.
import { createServer, type IncomingMessage } from 'node:http'
import { type AddressInfo } from 'node:net'
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose'

export const OIDC_CLIENT_ID = 'journey-oidc-client'
export const GITHUB_CLIENT_ID = 'journey-github-client'
const GITHUB_USER_ID = 4242

export interface ProviderRuntime {
  baseURL: string
  /** The account both providers vouch for; made with `user:add`, so it has a password nobody uses. */
  email: string
  /** A project the account owns. */
  key: string
}

/** What the worker's `providerServer` fixture has started. */
export const providerPublished: { runtime?: ProviderRuntime } = {}

export interface FakeProviders {
  url: string
  close(): Promise<void>
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return new URLSearchParams(Buffer.concat(chunks).toString())
}

/** Both providers vouch for `email`, a verified one. */
export async function fakeProviders(email: string): Promise<FakeProviders> {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  const idTokens = new Map<string, string>()
  const githubCodes = new Set<string>()
  let url = ''
  let counter = 0
  const server = createServer((request, response) => {
    void (async () => {
      const target = new URL(request.url ?? '/', 'http://fake')
      const path = target.pathname
      const json = (body: unknown, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const back = (query: URLSearchParams) => {
        const to = new URL(query.get('redirect_uri') ?? '')
        to.searchParams.set('state', query.get('state') ?? '')
        counter += 1
        const code = `code-${counter}`
        return { to, code }
      }
      if (path === '/.well-known/openid-configuration') {
        return json({
          issuer: url,
          authorization_endpoint: `${url}/authorize`,
          token_endpoint: `${url}/token`,
          jwks_uri: `${url}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        })
      }
      if (path === '/jwks') return json({ keys: [jwk] })
      if (path === '/authorize') {
        const { to, code } = back(target.searchParams)
        const now = Math.floor(Date.now() / 1000)
        idTokens.set(
          code,
          await new SignJWT({
            sub: 'journey-subject',
            email,
            email_verified: true,
            nonce: target.searchParams.get('nonce') ?? '',
          })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(url)
            .setAudience(OIDC_CLIENT_ID)
            .setIssuedAt(now - 60)
            .setExpirationTime(now + 300)
            .sign(privateKey),
        )
        to.searchParams.set('code', code)
        response.writeHead(302, { location: to.href })
        return response.end()
      }
      if (path === '/token' && request.method === 'POST') {
        const idToken = idTokens.get((await readForm(request)).get('code') ?? '')
        if (idToken === undefined) return json({ error: 'invalid_grant' }, 400)
        return json({ access_token: 'at', token_type: 'Bearer', id_token: idToken, expires_in: 60 })
      }
      if (path === '/login/oauth/authorize') {
        const { to, code } = back(target.searchParams)
        githubCodes.add(code)
        to.searchParams.set('code', code)
        response.writeHead(302, { location: to.href })
        return response.end()
      }
      if (path === '/login/oauth/access_token' && request.method === 'POST') {
        const code = (await readForm(request)).get('code') ?? ''
        if (!githubCodes.has(code)) return json({ error: 'bad_code' })
        return json({ access_token: `token-${code}`, token_type: 'bearer' })
      }
      const bearer = /^Bearer token-(.+)$/.exec(request.headers.authorization ?? '')?.[1]
      if (bearer === undefined || !githubCodes.has(bearer))
        return json({ message: 'Bad credentials' }, 401)
      if (path === '/user') return json({ id: GITHUB_USER_ID, login: 'journey' })
      if (path === '/user/emails') return json([{ email, primary: true, verified: true }])
      return json({ message: 'Not Found' }, 404)
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, close: () => new Promise((resolve) => server.close(() => resolve())) }
}
