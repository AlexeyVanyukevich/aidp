import { describe, expect, it } from 'vitest'
import { createGithubClient, GithubError } from '../../src/modules/github/client.js'
import { createGithub, GhFailedError } from '../../src/modules/github/resolver.js'

const TOKEN = 'ghp_secret_token_value'
const API = 'http://github.test'
const HEADERS = {
  authorization: `Bearer ${TOKEN}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
}

interface Sent {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
}

const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status })

function fake(answer: (sent: Sent) => Response | Error) {
  const sent: Sent[] = []
  const warnings: string[] = []
  const client = createGithubClient({
    baseUrl: API,
    warn: (line: string) => warnings.push(line),
    fetch: async (url: string, init: RequestInit) => {
      const headers = Object.fromEntries(
        Object.entries(init.headers as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      )
      const call = {
        method: init.method ?? 'GET',
        url,
        headers,
        body: init.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
      }
      sent.push(call)
      const reply = answer(call)
      if (reply instanceof Error) throw reply
      return reply
    },
  })
  return { client, sent, warnings }
}

const pull = (over: Record<string, unknown> = {}) => ({
  number: 7,
  html_url: 'https://github.com/o/p/pull/7',
  state: 'open',
  merged: false,
  head: { ref: 'board/A-1', repo: { full_name: 'o/p' } },
  ...over,
})

type Client = ReturnType<typeof fake>['client']
interface Operation {
  name: string
  call: (client: Client) => Promise<unknown>
  reply: (sent: Sent) => Response
  requests: [method: string, path: string, body?: unknown][]
}
const OPERATIONS: Operation[] = [
  {
    name: 'read a pull request',
    call: (c) => c.readPullRequest(TOKEN, 'o/p', 7),
    reply: () => json(200, pull()),
    requests: [['GET', '/repos/o/p/pulls/7']],
  },
  {
    name: 'read a pull request result',
    call: (c) => c.readResult(TOKEN, 'o/p', 7),
    reply: () => json(200, pull()),
    requests: [['GET', '/repos/o/p/pulls/7']],
  },
  {
    name: 'list open pull requests by head',
    call: (c) => c.listOpen(TOKEN, 'o/p', 'board/A-1'),
    reply: () => json(200, [pull()]),
    requests: [['GET', '/repos/o/p/pulls?state=open&head=o:board%2FA-1']],
  },
  {
    name: 'read the repository',
    call: (c) => c.readRepository(TOKEN, 'o/p'),
    reply: () => json(200, {}),
    requests: [['GET', '/repos/o/p']],
  },
  {
    name: 'merge, then delete the branch',
    call: (c) => c.merge(TOKEN, 'o/p', 7, 'abc123'),
    reply: (s) => (s.method === 'DELETE' ? json(204, null) : json(200, pull())),
    requests: [
      ['GET', '/repos/o/p/pulls/7'],
      ['PUT', '/repos/o/p/pulls/7/merge', { merge_method: 'rebase', sha: 'abc123' }],
      ['DELETE', '/repos/o/p/git/refs/heads/board/A-1'],
    ],
  },
  {
    name: 'close',
    call: (c) => c.close(TOKEN, 'o/p', 7),
    reply: () => json(200, pull({ state: 'closed' })),
    requests: [['PATCH', '/repos/o/p/pulls/7', { state: 'closed' }]],
  },
]

describe('the GitHub client', () => {
  it.each(OPERATIONS)('sends exactly: $name', async ({ call, reply, requests }) => {
    const { client, sent } = fake(reply)
    await call(client)
    expect(sent.map((s) => [s.method, s.url, s.body])).toEqual(
      requests.map(([method, path, body]) => [method, `${API}${path}`, body]),
    )
    for (const s of sent) expect(s.headers).toMatchObject(HEADERS)
  })

  it('reads the files of every page', async () => {
    const file = (n: number) => ({ filename: `f${n}`, additions: 1, deletions: 2 })
    const { client, sent } = fake((s) =>
      json(
        200,
        s.url.endsWith('page=1') ? Array.from({ length: 100 }, (_, n) => file(n)) : [file(100)],
      ),
    )
    const files = await client.listFiles(TOKEN, 'o/p', 7)
    expect(files).toHaveLength(101)
    expect(files).toContainEqual({ path: 'f100', additions: 1, deletions: 2 })
    expect(sent.map((s) => s.url)).toEqual([
      `${API}/repos/o/p/pulls/7/files?per_page=100&page=1`,
      `${API}/repos/o/p/pulls/7/files?per_page=100&page=2`,
    ])
  })

  it.each([
    ['merged', { state: 'closed', merged: true }, 'MERGED'],
    ['closed and not merged', { state: 'closed', merged: false }, 'CLOSED'],
    ['open', { state: 'open', merged: false }, 'OPEN'],
  ])('reports a %s pull request', async (_name, over, state) => {
    const { client } = fake(() => json(200, pull(over)))
    expect(await client.readPullRequest(TOKEN, 'o/p', 7)).toMatchObject({ state })
  })

  it('resolves a merge when only the branch delete fails, and says so', async () => {
    const { client, warnings } = fake((s) =>
      s.method === 'DELETE'
        ? json(422, { message: 'Reference does not exist' })
        : json(200, pull()),
    )
    await expect(client.merge(TOKEN, 'o/p', 7, 'abc')).resolves.toBeUndefined()
    expect(warnings).toEqual([expect.stringContaining('Reference does not exist')])
  })

  it.each([
    ['POST', '/repos/o/p/pulls/7/comments', { body: 'x' }],
    ['POST', '/repos/o/p/issues', {}],
    ['PATCH', '/repos/o/p/pulls/7', { title: 'x' }],
    ['PATCH', '/repos/o/p/pulls/7', { state: 'closed', title: 'x' }],
    ['DELETE', '/repos/o/p', undefined],
    ['GET', '/user', undefined],
  ])('refuses %s %s before sending it', async (method, path, body) => {
    const { client, sent } = fake(() => json(200, {}))
    await expect(client.request(TOKEN, 'test', method, path, body)).rejects.toThrow(
      'the board does not call',
    )
    expect(sent).toEqual([])
  })

  it.each([
    ['a refusal that echoes the token', () => json(401, { message: `Bad ${TOKEN}` })],
    ['a network failure that names the header', () => new Error(`bad header Bearer ${TOKEN}`)],
  ])('keeps the token out of the error: %s', async (_name, reply) => {
    const { client, warnings } = fake(reply)
    const error = await client.close(TOKEN, 'o/p', 7).then(
      () => undefined,
      (e: unknown) => e as GithubError,
    )
    expect(error).toBeInstanceOf(GithubError)
    const seen = JSON.stringify([error?.message, error?.stack, { ...error }, warnings])
    expect(seen).not.toContain(TOKEN)
    expect(seen).not.toMatch(/authorization/i)
  })
})

const MERGED_AT = '2026-02-03T04:05:06Z'
const CLOSED_AT = '2026-03-04T05:06:07Z'

describe('a pull request result', () => {
  it.each([
    [
      'merged',
      { state: 'closed', merged: true, merged_at: MERGED_AT, closed_at: CLOSED_AT },
      { state: 'MERGED', at: new Date(MERGED_AT) },
    ],
    [
      'closed',
      { state: 'closed', merged_at: null, closed_at: CLOSED_AT },
      { state: 'CLOSED', at: new Date(CLOSED_AT) },
    ],
    ['open', { state: 'open', merged_at: null, closed_at: null }, { state: 'OPEN' }],
  ])('of a %s one carries GitHub’s time', async (_name, over, result) => {
    const { client } = fake(() => json(200, pull(over)))
    expect(await client.readResult(TOKEN, 'o/p', 7)).toEqual(result)
  })

  it.each([
    ['merged with no time', () => json(200, pull({ state: 'closed', merged: true }))],
    ['closed with no time', () => json(200, pull({ state: 'closed' }))],
    ['not there', () => json(404, { message: 'Not Found' })],
  ])('is a failed read for one %s', async (_name, reply) => {
    const { client } = fake(reply)
    await expect(client.readResult(TOKEN, 'o/p', 7)).rejects.toBeInstanceOf(GithubError)
  })

  const throughGh = (answer: Record<string, unknown>) => {
    const calls: string[][] = []
    const pulls = createGithub({
      authMode: 'local',
      client: createGithubClient({ baseUrl: API }),
      credential: async () => null,
      gh: async (args) => {
        calls.push(args)
        return { code: 0, stdout: JSON.stringify(answer), stderr: '' }
      },
      log: { warn: () => undefined },
    }).forRepository({ github_repo: 'o/p', github_token_enc: null })
    return { pulls, calls }
  }

  it.each([
    [
      'merged',
      { state: 'MERGED', mergedAt: MERGED_AT, closedAt: CLOSED_AT },
      { state: 'MERGED', at: new Date(MERGED_AT) },
    ],
    [
      'closed',
      { state: 'CLOSED', mergedAt: null, closedAt: CLOSED_AT },
      { state: 'CLOSED', at: new Date(CLOSED_AT) },
    ],
    ['open', { state: 'OPEN', mergedAt: null, closedAt: null }, { state: 'OPEN' }],
  ])('of a %s one is asked of gh with its times', async (_name, answer, result) => {
    const { pulls, calls } = throughGh(answer)
    expect(await pulls.result(7)).toEqual(result)
    expect(calls).toEqual([
      ['pr', 'view', '7', '--repo', 'o/p', '--json', 'state,mergedAt,closedAt'],
    ])
  })

  it('is a failed read when gh gives no time', async () => {
    const { pulls } = throughGh({ state: 'MERGED', mergedAt: null, closedAt: null })
    await expect(pulls.result(7)).rejects.toBeInstanceOf(GhFailedError)
  })
})
