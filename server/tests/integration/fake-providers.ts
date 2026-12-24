import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose'

async function readBody(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return new URLSearchParams(Buffer.concat(chunks).toString())
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    })
  })
}

export interface IdToken {
  sub: string
  email?: string
  email_verified?: boolean
  nonce: string
  aud?: string
  /** Seconds from now; negative is already expired. */
  expiresIn?: number
}

export interface FakeOidc {
  issuer: string
  /** Requests the token endpoint has answered. */
  tokenRequests: () => number
  /** An authorization code the token endpoint will exchange for this ID token. */
  code: (token: IdToken) => Promise<string>
  /** A code the token endpoint answers with an error. */
  failingCode: () => string
  close: () => Promise<void>
}

/** A local OpenID Connect provider: discovery, key set, token endpoint and signed ID tokens. */
export async function startFakeOidc(clientId: string): Promise<FakeOidc> {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  const codes = new Map<string, string>()
  let requests = 0
  let issuer = ''
  const server = createServer((request, response) => {
    void (async () => {
      const path = (request.url ?? '').split('?')[0]
      const json = (body: unknown, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      if (path === '/.well-known/openid-configuration') {
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        })
      }
      if (path === '/jwks') return json({ keys: [jwk] })
      if (path === '/token' && request.method === 'POST') {
        requests += 1
        const form = await readBody(request)
        const idToken = codes.get(form.get('code') ?? '')
        if (idToken === undefined || !form.get('code_verifier')) {
          return json({ error: 'invalid_grant' }, 400)
        }
        return json({ access_token: 'at', token_type: 'Bearer', id_token: idToken, expires_in: 60 })
      }
      return json({ error: 'not_found' }, 404)
    })()
  })
  issuer = await listen(server)
  let counter = 0
  return {
    issuer,
    tokenRequests: () => requests,
    async code(token) {
      const { expiresIn, aud, ...rest } = token
      const jwt = await new SignJWT({ ...rest })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer)
        .setAudience(aud ?? clientId)
        .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
        .setExpirationTime(Math.floor(Date.now() / 1000) + (expiresIn ?? 300))
        .sign(privateKey)
      counter += 1
      const code = `code-${counter}`
      codes.set(code, jwt)
      return code
    },
    failingCode: () => 'unknown-code',
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

export interface GithubAccount {
  id: number
  emails: { email: string; primary: boolean; verified: boolean }[]
}

export interface FakeGithub {
  url: string
  /** The number of requests of any kind that reached the server. */
  requests: () => number
  /** An authorization code that signs in as this account. */
  code: (account: GithubAccount) => string
  close: () => Promise<void>
}

/** A local GitHub: the OAuth token endpoint and the REST user and emails. */
export async function startFakeGithub(): Promise<FakeGithub> {
  const accounts = new Map<string, GithubAccount>()
  let requests = 0
  const server = createServer((request, response) => {
    void (async () => {
      requests += 1
      const path = (request.url ?? '').split('?')[0]
      const json = (body: unknown, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      if (path === '/login/oauth/access_token' && request.method === 'POST') {
        const form = await readBody(request)
        const code = form.get('code') ?? ''
        if (!accounts.has(code) || !form.get('code_verifier')) return json({ error: 'bad_code' })
        return json({ access_token: `token-${code}`, token_type: 'bearer' })
      }
      const token = /^Bearer token-(.+)$/.exec(request.headers.authorization ?? '')?.[1]
      const account = token === undefined ? undefined : accounts.get(token)
      if (account === undefined) return json({ message: 'Bad credentials' }, 401)
      if (path === '/user') return json({ id: account.id, login: `user${account.id}` })
      if (path === '/user/emails') return json(account.emails)
      return json({ message: 'Not Found' }, 404)
    })()
  })
  const url = await listen(server)
  let counter = 0
  return {
    url,
    requests: () => requests,
    code(account) {
      counter += 1
      const code = `gh-${counter}`
      accounts.set(code, account)
      return code
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
