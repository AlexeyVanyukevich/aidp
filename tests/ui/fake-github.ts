// Stands in for GitHub's REST API for the journeys' servers: it accepts one token, and reads,
// lists and files the pull requests a journey added. Each stack has its own, which a journey knows
// only by its address, so it adds one over HTTP, at `/_test/pulls`.
import { createServer } from 'node:http'
import { type AddressInfo } from 'node:net'

/** The only token it accepts; any other is answered 401, as GitHub answers a wrong one. */
export const GOOD_TOKEN = 'ghp_journey_accepted'

export interface AddedPull {
  repo: string
  number: number
  branch: string
  state: 'open' | 'closed'
}

export interface FakeGithub {
  url: string
  close(): Promise<void>
}

const shaped = ({ repo, number, branch, state }: AddedPull) => ({
  number,
  html_url: `https://github.com/${repo}/pull/${number}`,
  state,
  merged: false,
  head: { ref: branch, repo: { full_name: repo } },
})

export async function fakeGithub(): Promise<FakeGithub> {
  const pulls: AddedPull[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')))
    request.on('end', () => {
      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', 'http://fake')
      const reply = (status: number, json: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(json))
      }
      if (method === 'POST' && url.pathname === '/_test/pulls') {
        pulls.push(JSON.parse(text) as AddedPull)
        return reply(201, {})
      }
      if (request.headers.authorization !== `Bearer ${GOOD_TOKEN}`)
        return reply(401, { message: 'Bad credentials' })
      const [, repo, rest = ''] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(url.pathname) ?? []
      if (repo === undefined || method !== 'GET') return reply(404, { message: 'Not Found' })
      if (rest === '') return reply(200, { full_name: repo })
      const own = pulls.filter((pull) => pull.repo === repo)
      if (rest === '/pulls') {
        const head = url.searchParams.get('head')?.split(':')[1]
        return reply(
          200,
          own.filter((pull) => pull.state === 'open' && pull.branch === head).map(shaped),
        )
      }
      const [, number, files] = /^\/pulls\/(\d+)(\/files)?$/.exec(rest) ?? []
      const found = own.find((pull) => pull.number === Number(number))
      if (found === undefined) return reply(404, { message: 'Not Found' })
      if (files !== undefined)
        return reply(200, [{ filename: 'src/retry.ts', additions: 1, deletions: 1 }])
      return reply(200, shaped(found))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}
