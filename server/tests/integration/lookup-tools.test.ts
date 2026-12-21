import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createLookup } from '../../src/modules/lookup/lookup.js'
import { hashToken } from '../../src/shared/tokens.js'
import { seedProject, seedTask } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/lookup/${name}`, import.meta.url), 'utf8')

const json = (body: string) => () => new Response(body, { status: 200 })
const status = (code: number) => () => new Response('{}', { status: code })
const redirect = (to: string) => () =>
  new Response(null, { status: 302, headers: { location: to } })

/** A fetch that serves `answers` by URL and records what was asked. */
function serving(answers: Record<string, () => Response>) {
  const asked: { url: string; agent: string | null }[] = []
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    asked.push({ url, agent: new Headers(init?.headers).get('user-agent') })
    expect(init?.redirect).toBe('manual')
    return (answers[url] ?? status(404))()
  }
  return { asked, lookup: createLookup({ fetch }) }
}

const NPM = 'https://registry.npmjs.org'
const PYPI = 'https://pypi.org/pypi'
const CRATES = 'https://crates.io/api/v1/crates'
const NODE = 'https://nodejs.org/dist/index.json'
const PYTHON = 'https://www.python.org/api/v2/downloads/release/?is_published=true'
const RUST = 'https://static.rust-lang.org/dist/channel-rust-stable.toml'
const AGENT = 'aidp-board (+https://github.com/AlexeyVanyukevich/aidp)'

const pypi = (info: Record<string, unknown>) => {
  const body = JSON.parse(fixture('pypi-requests.json')) as { info: Record<string, unknown> }
  return json(JSON.stringify({ ...body, info: { ...body.info, ...info } }))
}

const found = (version: string, deprecated: boolean | string, message: string | null = null) => ({
  found: true,
  latest_version: version,
  deprecated,
  deprecation_message: message,
})

const PACKAGES: {
  name: string
  registry: string
  package: string
  url: string
  answer: () => Response
  expected: unknown
}[] = [
  {
    name: 'an npm package',
    registry: 'npm',
    package: 'typescript',
    url: `${NPM}/typescript/latest`,
    answer: json(fixture('npm-typescript.json')),
    expected: found('7.1.2', false),
  },
  {
    name: 'a deprecated npm package',
    registry: 'npm',
    package: 'request',
    url: `${NPM}/request/latest`,
    answer: json(fixture('npm-request.json')),
    expected: found(
      '2.88.2',
      true,
      'request has been deprecated, see https://github.com/request/request/issues/3142',
    ),
  },
  {
    name: 'a scoped npm package with a long deprecation',
    registry: 'npm',
    package: '@types/node',
    url: `${NPM}/@types/node/latest`,
    answer: json(JSON.stringify({ version: '1.0.0', deprecated: 'x'.repeat(600) })),
    expected: found('1.0.0', true, 'x'.repeat(500)),
  },
  {
    name: 'a PyPI package',
    registry: 'pypi',
    package: 'requests',
    url: `${PYPI}/requests/json`,
    answer: pypi({}),
    expected: found('2.34.2', false),
  },
  {
    name: 'a yanked PyPI release',
    registry: 'pypi',
    package: 'requests',
    url: `${PYPI}/requests/json`,
    answer: pypi({ yanked: true, yanked_reason: 'broken' }),
    expected: found('2.34.2', true, 'broken'),
  },
  {
    name: 'an inactive PyPI package',
    registry: 'pypi',
    package: 'requests',
    url: `${PYPI}/requests/json`,
    answer: pypi({ classifiers: ['Development Status :: 7 - Inactive'] }),
    expected: found('2.34.2', true),
  },
  {
    name: 'a crate',
    registry: 'crates',
    package: 'serde',
    url: `${CRATES}/serde?include=`,
    answer: json(fixture('crates-serde.json')),
    expected: found('1.0.230', 'not_reported'),
  },
  {
    name: 'an unknown package',
    registry: 'npm',
    package: 'no-such-package',
    url: `${NPM}/no-such-package/latest`,
    answer: status(404),
    expected: { found: false },
  },
]

const RUNTIMES = [
  {
    runtime: 'node',
    url: NODE,
    body: 'node-index.json',
    releases: [
      { version: '26.15.1', date: '2026-12-17', lts: 'Lithium' },
      { version: '26.15.0', date: '2026-12-07', lts: 'Lithium' },
      { version: '26.12.1', date: '2026-10-21', lts: false },
    ],
  },
  {
    runtime: 'python',
    url: PYTHON,
    body: 'python-releases.json',
    releases: [
      { version: '3.14.11', date: '2026-12-08' },
      { version: '3.15.3', date: '2026-12-08' },
      { version: '3.11.18', date: '2026-10-25' },
    ],
  },
  {
    runtime: 'rust',
    url: RUST,
    body: 'rust-stable.toml',
    releases: [{ version: '1.100.1', date: '2026-11-27' }],
  },
]

const FAILURES: { name: string; answer: () => Response; url?: string }[] = [
  { name: 'a non-2xx answer', answer: status(500) },
  { name: 'an oversized body', answer: json('x'.repeat(11 * 1024 * 1024)) },
  { name: 'a redirect to another host', answer: redirect('https://example.com/typescript') },
  { name: 'a body that is not what the source sends', answer: json('<html>') },
]

const BAD_NAMES = [
  { registry: 'npm', name: '../etc' },
  { registry: 'npm', name: 'a b' },
  { registry: 'npm', name: '@scope/' },
  { registry: 'pypi', name: 'x/y' },
  { registry: 'pypi', name: '-x' },
  { registry: 'crates', name: 'serde?x=1' },
  { registry: 'crates', name: 'x'.repeat(65) },
]

describe('lookups (AC11)', () => {
  it.each(PACKAGES)('answers for $name, asking the fixed host', async (row) => {
    const { asked, lookup } = serving({ [row.url]: row.answer })
    expect(await lookup.package(row.registry as 'npm', row.package)).toEqual(row.expected)
    expect(asked).toEqual([{ url: row.url, agent: AGENT }])
  })

  it.each(RUNTIMES)('lists the releases of $runtime', async (row) => {
    const { asked, lookup } = serving({ [row.url]: json(fixture(row.body)) })
    expect(await lookup.runtime(row.runtime as 'node')).toEqual({ releases: row.releases })
    expect(asked).toEqual([{ url: row.url, agent: AGENT }])
  })

  it('gives at most 30 releases', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      version: `v1.0.${i}`,
      date: '2026-01-01',
      lts: false,
    }))
    const { lookup } = serving({ [NODE]: json(JSON.stringify(many)) })
    const answer = (await lookup.runtime('node')) as { releases: unknown[] }
    expect(answer.releases).toHaveLength(30)
  })

  it.each(FAILURES)('is an error naming the source for $name', async (row) => {
    const { asked, lookup } = serving({ [`${NPM}/typescript/latest`]: row.answer })
    await expect(lookup.package('npm', 'typescript')).rejects.toThrow('registry.npmjs.org')
    expect(asked.map((a) => new URL(a.url).host)).toEqual(['registry.npmjs.org'])
  })

  it('is an error for a runtime list that cannot be read', async () => {
    const { lookup } = serving({ [RUST]: status(503) })
    await expect(lookup.runtime('rust')).rejects.toThrow('static.rust-lang.org')
  })

  it('follows a redirect on the same host', async () => {
    const { asked, lookup } = serving({
      [`${PYPI}/Requests/json`]: redirect('/pypi/requests/json'),
      [`${PYPI}/requests/json`]: pypi({}),
    })
    expect(await lookup.package('pypi', 'Requests')).toEqual(found('2.34.2', false))
    expect(asked.map((a) => a.url)).toEqual([`${PYPI}/Requests/json`, `${PYPI}/requests/json`])
  })

  it('gives up after its time limit', async () => {
    const lookup = createLookup({
      timeLimitMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    })
    await expect(lookup.package('npm', 'typescript')).rejects.toThrow('registry.npmjs.org')
  })

  it.each(BAD_NAMES)('asks nothing for the $registry name $name', async (row) => {
    const { asked, lookup } = serving({})
    await expect(lookup.package(row.registry as 'npm', row.name)).rejects.toThrow('name')
    expect(asked).toEqual([])
  })
})

let app: FastifyInstance
let base: string
beforeAll(async () => {
  app = await buildTestApp({
    lookup: serving({ [`${NPM}/typescript/latest`]: json(fixture('npm-typescript.json')) }).lookup,
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://127.0.0.1:${address.port}`
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})
const db = () => getTestDb()

/** A client holding the token of a run of `kind`, or of a help of its spec gate in `mode`. */
async function session(start: boolean, kind: 'spec' | 'delivery', mode?: 'review' | 'restate') {
  const project = await seedProject(db())
  const task = await seedTask(db(), project.id, { state: 'spec_review' })
  await db().updateTable('tasks').set({ start }).where('id', '=', task.id).execute()
  const run = await db()
    .insertInto('runs')
    .values({
      task_id: task.id,
      kind: mode === undefined ? kind : 'help',
      number: 1,
      spec_version: kind === 'delivery' ? 1 : null,
      status: 'running',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  let helpId: string | null = null
  if (mode !== undefined) {
    const help = await db()
      .insertInto('helps')
      .values({
        run_id: run.id,
        decision: 'spec_review',
        mode,
        status: 'running',
        subject: JSON.stringify({ spec_version: 1 }),
        created_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    helpId = help.id
  }
  await db()
    .insertInto('run_tokens')
    .values({
      run_id: run.id,
      help_id: helpId,
      token_hash: hashToken('t'),
      expires_at: new Date(Date.now() + 60_000),
    })
    .execute()
  const client = new Client({ name: 'test', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: 'Bearer t' } },
  })
  await client.connect(transport as Transport)
  return client
}

const TOKENS = [
  { name: 'a Start task’s spec run', start: true, kind: 'spec', offered: true },
  { name: 'another spec run', start: false, kind: 'spec', offered: false },
  { name: 'a Start review help', start: true, kind: 'spec', mode: 'review', offered: true },
  { name: 'a Start restate help', start: true, kind: 'spec', mode: 'restate', offered: false },
  { name: 'another review help', start: false, kind: 'spec', mode: 'review', offered: false },
  { name: 'a Start task’s delivery run', start: true, kind: 'delivery', offered: false },
] as const

const LOOKUPS = ['lookup_package', 'lookup_runtime']

describe('the lookup tools on a token (AC12)', () => {
  it.each(TOKENS)('are offered to $name: $offered', async (row) => {
    const client = await session(row.start, row.kind, 'mode' in row ? row.mode : undefined)
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    expect(names.filter((name) => LOOKUPS.includes(name)).sort()).toEqual(
      row.offered ? LOOKUPS : [],
    )
  })

  it('answer as the lookup does, and as an error when it fails', async () => {
    const client = await session(true, 'spec')
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as {
        content: { text: string }[]
        isError?: boolean
      }
    const answered = await call('lookup_package', { registry: 'npm', name: 'typescript' })
    expect(JSON.parse(answered.content[0]!.text)).toEqual(found('7.1.2', false))
    const failed = await call('lookup_runtime', { runtime: 'node' })
    expect(failed.isError).toBe(true)
    expect(failed.content[0]!.text).toContain('nodejs.org')
  })
})
