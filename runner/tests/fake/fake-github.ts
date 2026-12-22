// Stands in for GitHub's REST API: opens, reads, lists and edits pull requests, keeping each
// request it was sent. A scenario runs its board and daemons in this process, or as children of it,
// so one server serves them all.
import { createServer } from 'node:http'
import { type AddressInfo } from 'node:net'

export interface Sent {
  method: string
  path: string
  authorization: string
  body: unknown
}

export interface FakeGithub {
  url: string
  sent: Sent[]
  /** Forgets every request and pull request, between scenarios. */
  reset(): void
  close(): Promise<void>
}

interface Pull {
  number: number
  html_url: string
  state: 'open'
  head: { ref: string; repo: { full_name: string } }
}

export async function fakeGithub(): Promise<FakeGithub> {
  const sent: Sent[] = []
  const pulls: Pull[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')))
    request.on('end', () => {
      const method = request.method ?? 'GET'
      const path = request.url ?? '/'
      const body = text === '' ? undefined : (JSON.parse(text) as unknown)
      sent.push({ method, path, authorization: request.headers.authorization ?? '', body })
      const reply = (status: number, json: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(json))
      }
      const [, repo, rest = ''] = /^\/repos\/([^/]+\/[^/?]+)\/pulls(.*)$/.exec(path) ?? []
      if (repo === undefined) return reply(404, { message: 'Not Found' })
      if (method === 'POST' && rest === '') {
        const number = 7 + pulls.length
        const made: Pull = {
          number,
          html_url: `https://github.com/${repo}/pull/${number}`,
          state: 'open',
          head: { ref: (body as { head: string }).head, repo: { full_name: repo } },
        }
        pulls.push(made)
        return reply(201, made)
      }
      if (method === 'GET' && rest.startsWith('?')) {
        const head = new URLSearchParams(rest).get('head')?.split(':')[1]
        return reply(
          200,
          pulls.filter((pull) => pull.head.ref === head),
        )
      }
      const found = pulls.find((pull) => rest === `/${pull.number}`)
      return found === undefined ? reply(404, { message: 'Not Found' }) : reply(200, found)
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sent,
    reset: () => {
      sent.length = 0
      pulls.length = 0
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}
