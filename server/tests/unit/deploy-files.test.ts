import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

/** The lines of one service of the compose file, up to the next service or top-level key. */
function service(compose: string, name: string): string {
  const lines = compose.split('\n')
  const start = lines.findIndex((line) => line === `  ${name}:`)
  if (start < 0) throw new Error(`no service ${name}`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^ {0,2}\S/.test(line))
  return rest.slice(0, end < 0 ? undefined : end).join('\n')
}

describe('the hosted stack (AC16)', () => {
  const compose = read('deploy/docker-compose.yml')
  const caddy = read('deploy/Caddyfile')

  it.each([
    ['db', false],
    ['server', false],
    ['proxy', true],
  ])('%s publishes ports: %s', (name, publishes) => {
    expect(/^\s{4}ports:/m.test(service(compose, name))).toBe(publishes)
  })

  it('publishes only 80 and 443', () => {
    expect(service(compose, 'proxy')).toMatch(/'80:80'[\s\S]*'443:443'/)
  })

  it('gives the database a named volume and a health check', () => {
    const db = service(compose, 'db')
    expect(db).toContain('db-data:/var/lib/postgresql/data')
    expect(db).toContain('healthcheck:')
  })

  it.each([
    'AUTH_MODE: hosted',
    'HOST: 0.0.0.0',
    "TRUST_PROXY: 'true'",
    'BOARD_HOME: /data',
    'board-home:/data',
    'condition: service_healthy',
  ])('sets %s on the server', (line) => {
    expect(service(compose, 'server')).toContain(line)
  })

  it.each([
    ['deploy/docker-compose.yml', 'RUNNER_KEY:?'],
    ['deploy/.env.example', 'RUNNER_KEY='],
  ])('%s no longer asks for %s', (path, text) => {
    expect(read(path)).not.toContain(text)
  })

  it('writes no secret value', () => {
    for (const text of [compose, read('deploy/.env.example')]) {
      expect(text).not.toMatch(
        /^\s*(POSTGRES_PASSWORD|RUNNER_KEY|SECRETS_KEY)[:=][ \t]*(?!\$\{)\S/m,
      )
    }
  })

  it('forwards the runner and MCP routes, keeps Host and trusts no proxy list (AC39)', () => {
    expect(caddy).not.toContain('/api/runner')
    expect(caddy).not.toContain('/mcp*')
    expect(caddy).not.toMatch(/^\s*respond\b/m)
    expect(caddy).toContain('reverse_proxy server:4100')
    expect(caddy).not.toContain('trusted_proxies')
    expect(caddy).not.toMatch(/header_up\s+Host/i)
  })
})

describe('the documentation (AC17)', () => {
  const readme = read('README.md')
  const architecture = read('docs/architecture.md')
  const env = read('.env.example')

  it('drops the sentences that went stale', () => {
    expect(readme).not.toContain('cannot yet be offered')
    expect(architecture).not.toContain('Sign-in attempts are still not limited')
  })

  it.each([
    'deploy/.env.example',
    'docker compose up -d',
    'user:add',
    '/api/auth/oidc/callback',
    '/api/auth/github/callback',
    'BOARD_HOME',
    'clone_failed',
    'project:hand-over',
  ])('the README recipe names %s', (phrase) => {
    expect(readme).toContain(phrase)
  })

  it.each([
    'HOST',
    'PUBLIC_URL',
    'TRUST_PROXY',
    'OIDC_ISSUER',
    'OIDC_CLIENT_ID',
    'OIDC_CLIENT_SECRET',
    'OIDC_NAME',
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'GITHUB_OAUTH_URL',
  ])('.env.example lists %s', (name) => {
    expect(env).toMatch(new RegExp(`^${name}=`, 'm'))
  })
})
