import { describe, expect, it } from 'vitest'
import type { Exec } from '../../src/exec.js'
import { Git, GitError } from '../../src/git.js'
import { createGithubApi } from '../../src/github-api.js'

const TOKEN = 'ghp_runner_secret_value'
const PR = { githubRepo: 'o/p', number: 7 }

interface Sent {
  method: string
  url: string
  body: unknown
  authorization: string | null
  accept: string | null
  version: string | null
}

/** A Git with a token in its environment and a GitHub that answers `reply`; gh is never run. */
function world(reply: (method: string, url: string) => Response) {
  const sent: Sent[] = []
  const started: string[] = []
  const exec: Exec = async (cmd) => {
    started.push(cmd)
    return { code: 0, stdout: '', stderr: '' }
  }
  const git = new Git(exec, null, undefined, undefined, {
    env: { BOARD_GITHUB_TOKEN: TOKEN },
    credential: async () => null,
    apiUrl: 'http://github.test',
    fetch: async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      const method = init.method ?? 'GET'
      sent.push({
        method,
        url: url.replace('http://github.test', ''),
        body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
        authorization: headers.get('authorization'),
        accept: headers.get('accept'),
        version: headers.get('x-github-api-version'),
      })
      return reply(method, url)
    },
  })
  return { git, sent, started }
}

const answer = (over: object = {}) => ({
  number: 7,
  html_url: 'https://github.com/o/p/pull/7',
  state: 'open',
  head: { ref: 'board/A-1', repo: { full_name: 'o/p' } },
  ...over,
})
const headers = {
  authorization: `Bearer ${TOKEN}`,
  accept: 'application/vnd.github+json',
  version: '2022-11-28',
}

describe('the runner’s pull-request steps over the REST API', () => {
  it('creates a pull request and reports GitHub’s number and URL', async () => {
    const { git, sent, started } = world(() => Response.json(answer()))
    const made = await git.createPr('/wt', {
      githubRepo: 'o/p',
      base: 'main',
      branch: 'board/A-1',
      title: 't',
      body: 'b',
    })
    expect(made).toEqual({ number: 7, url: 'https://github.com/o/p/pull/7' })
    expect(sent).toEqual([
      {
        method: 'POST',
        url: '/repos/o/p/pulls',
        body: { title: 't', head: 'board/A-1', base: 'main', body: 'b' },
        ...headers,
      },
    ])
    expect(started).toEqual([])
  })

  it('rewrites only the body', async () => {
    const { git, sent } = world(() => Response.json(answer()))
    await git.editPrBody('/wt', { ...PR, body: 'new' })
    expect(sent).toEqual([
      { method: 'PATCH', url: '/repos/o/p/pulls/7', body: { body: 'new' }, ...headers },
    ])
  })

  it.each([
    ['OPEN', {}],
    ['MERGED', { state: 'closed', merged: true }],
    ['CLOSED', { state: 'closed', merged: false }],
  ])('reads a %s pull request', async (state, over) => {
    const { git, sent } = world(() => Response.json(answer(over)))
    expect(await git.prState('/wt', PR)).toBe(state)
    expect(sent.map((call) => [call.method, call.url])).toEqual([['GET', '/repos/o/p/pulls/7']])
  })

  it.each([
    ['its own branch’s', [answer()], { number: 7, url: 'https://github.com/o/p/pull/7' }],
    ['none', [], null],
    ['not a fork’s', [answer({ head: { ref: 'b', repo: { full_name: 'x/p' } } })], null],
  ])('lists open pull requests by head: %s', async (_name, listed, found) => {
    const { git, sent } = world(() => Response.json(listed))
    expect(await git.findPr('/wt', { githubRepo: 'o/p', branch: 'board/A-1' })).toEqual(found)
    expect(sent.map((call) => [call.method, call.url])).toEqual([
      ['GET', '/repos/o/p/pulls?state=open&head=o:board%2FA-1'],
    ])
  })

  it.each([
    [
      'a refusal that echoes the token',
      () => Response.json({ message: `Bad credentials ${TOKEN}` }, { status: 401 }),
    ],
    [
      'a network failure that quotes a header',
      (): Response => {
        throw new TypeError(`invalid header Bearer ${TOKEN}`)
      },
    ],
  ])('keeps the token out of the error: %s', async (_name, reply) => {
    const { git } = world(reply)
    const error = await git.prState('/wt', PR).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GitError)
    const all = JSON.stringify([
      (error as GitError).message,
      (error as GitError).output,
      (error as GitError).stack,
      error,
    ])
    expect(all).not.toContain('runner_secret')
  })
})

describe('the runner’s GitHub client', () => {
  it.each([
    ['PUT', '/repos/o/p/pulls/7/merge', { merge_method: 'rebase' }],
    ['PATCH', '/repos/o/p/pulls/7', { state: 'closed' }],
    ['PATCH', '/repos/o/p/pulls/7', { body: 'b', state: 'closed' }],
    ['DELETE', '/repos/o/p/git/refs/heads/b', undefined],
    ['GET', '/repos/o/p', undefined],
    ['GET', '/repos/o/p/pulls/7/files?per_page=100&page=1', undefined],
    ['POST', '/repos/o/p/issues', { title: 't' }],
    ['POST', '/repos/o/p/issues/7/comments', { body: 'b' }],
  ])('refuses %s %s before sending it', async (method, path, body) => {
    const sent: string[] = []
    const api = createGithubApi({
      fetch: async (url: string) => {
        sent.push(url)
        return Response.json({})
      },
    })
    await expect(api.request(TOKEN, 'pr view', method, path, body)).rejects.toThrow(
      'the board does not call',
    )
    expect(sent).toEqual([])
  })
})
