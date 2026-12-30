import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  ANY_FOLDER,
  buildTestApp,
  closeTestDb,
  getTestDb,
  resetDb,
  TEST_MACHINE_ID,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { seedProject, seedQueuedRun, seedTask, setProjectPath } from './fixtures.js'
import { queueDeliveryRun } from '../../src/modules/specs/spec.service.js'
import type { PathRules } from '../../src/modules/projects/repo-path.js'
import type { RepoInspector } from '../../src/modules/projects/repo-inspector.js'

const fakeInspector: RepoInspector = {
  async inspect(path) {
    if (path === '/repos/pay') return { isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] }
    if (path === '/repos/other')
      return { isGitRepo: true, remotes: ['git@github.com:owner/other.git'] }
    return { isGitRepo: false, remotes: [] }
  },
  // `pnpm …` does not resolve; `noshell …` stands for a machine with no shell to check it with.
  async commandExists(command) {
    if (command.startsWith('noshell')) return 'no_shell'
    return command.startsWith('pnpm') ? 'no' : 'yes'
  },
}

const VALID = {
  key: 'PAY',
  name: 'Payments',
  repo_path: '/repos/pay',
  github_repo: 'owner/pay',
  base_branch: 'main',
}

let app: FastifyInstance
beforeAll(async () => {
  app = await buildTestApp({ repoInspector: fakeInspector })
})
beforeEach(resetDb)
afterAll(async () => {
  await app.close()
  await closeTestDb()
})

describe('POST /api/projects', () => {
  it('registers a target repository', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({ ...VALID, setup_command: null })

    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(list.json()).toEqual([expect.objectContaining({ key: 'PAY' })])
  })

  it('starts the project with one default command, `npm test`, unchecked', async () => {
    const asked: string[] = []
    const watching = await buildTestApp({
      repoInspector: {
        ...fakeInspector,
        commandExists: async (command) => {
          asked.push(command)
          return 'yes' as const
        },
      },
    })
    try {
      const response = await watching.inject({
        method: 'POST',
        url: '/api/projects',
        payload: VALID,
      })
      expect(response.statusCode).toBe(201)
      expect(response.json()).not.toHaveProperty('test_command')
      const commands = await watching.inject({
        method: 'GET',
        url: '/api/projects/PAY/test-commands',
      })
      expect(commands.json()).toEqual([
        { id: expect.any(String), name: 'tests', command: 'npm test', is_default: true },
      ])
      expect(asked).toEqual([])
    } finally {
      await watching.close()
    }
  })

  it('refuses a body with test_command and registers nothing', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { ...VALID, test_command: 'npm test' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).json()).toEqual([])
  })

  it.each([
    ['a path that is not a repository', { repo_path: '/repos/missing' }, 'repo_path'],
    ['a repository whose remote is another', { repo_path: '/repos/other' }, 'github_repo'],
  ])('refuses %s, naming the field', async (_name, change, field) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { ...VALID, ...change },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'validation_error', details: { field } })
  })

  it.each([
    ['a lower-case key', { key: 'pay' }],
    ['a relative path', { repo_path: 'repos/pay' }],
    ['a repository without an owner', { github_repo: 'pay' }],
    ['a test command', { test_command: 'npm test' }],
    ['an unknown field', { colour: 'blue' }],
  ])('refuses %s at the schema', async (_name, change) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { ...VALID, ...change },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
  })

  it('refuses a second project with the same key', async () => {
    await app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
    const response = await app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'validation_error', details: { field: 'key' } })
  })
})

describe('repo_kept', () => {
  it('AC1: is false for a project made with its own path, in every response', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
    expect(created.json().repo_kept).toBe(false)
    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(list.json()).toEqual([expect.objectContaining({ key: 'PAY', repo_kept: false })])
    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/projects/PAY',
      payload: { batch_suggest: 'one' },
    })
    expect(patched.json().repo_kept).toBe(false)
  })
})

describe('the setup command', () => {
  const post = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/projects', payload: { ...VALID, ...payload } })
  const list = async () => (await app.inject({ method: 'GET', url: '/api/projects' })).json()
  const patch = (url: string, payload: unknown) =>
    app.inject({ method: 'PATCH', url, payload: payload as object })

  it('is stored when it resolves, and listed', async () => {
    const response = await post({ setup_command: 'npm ci' })
    expect(response.statusCode).toBe(201)
    expect((await list())[0]).toMatchObject({ setup_command: 'npm ci' })
  })

  it.each([
    ['omitted', {}],
    ['blank', { setup_command: '  ' }],
    ['null', { setup_command: null }],
  ])('is null when %s', async (_name, change) => {
    const response = await post(change)
    expect(response.statusCode).toBe(201)
    expect(response.json().setup_command).toBeNull()
  })

  it('is refused at creation when it does not resolve, and no project is made', async () => {
    const response = await post({ setup_command: 'pnpm install' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field: 'setup_command' },
    })
    expect(await list()).toEqual([])
  })

  it('is set and cleared by PATCH', async () => {
    await post({})
    const set = await patch('/api/projects/PAY', { setup_command: 'npm ci' })
    expect(set.statusCode).toBe(200)
    expect(set.json()).toMatchObject({ key: 'PAY', setup_command: 'npm ci' })
    expect((await list())[0]).toMatchObject({ setup_command: 'npm ci' })
    const cleared = await patch('/api/projects/PAY', { setup_command: null })
    expect(cleared.json().setup_command).toBeNull()
    await patch('/api/projects/PAY', { setup_command: 'npm ci' })
    expect(
      (await patch('/api/projects/PAY', { setup_command: ' ' })).json().setup_command,
    ).toBeNull()
  })

  it('refuses PATCH of another field or of an unresolvable command, leaving the project', async () => {
    await post({ setup_command: 'npm ci' })
    expect((await patch('/api/projects/PAY', { name: 'New' })).statusCode).toBe(400)
    expect(
      (await patch('/api/projects/PAY', { setup_command: 'npm ci', name: 'New' })).statusCode,
    ).toBe(400)
    const bad = await patch('/api/projects/PAY', { setup_command: 'pnpm install' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ details: { field: 'setup_command' } })
    expect((await list())[0]).toMatchObject({ name: 'Payments', setup_command: 'npm ci' })
  })

  it('answers 404 for an unknown key', async () => {
    expect((await patch('/api/projects/NOPE', { setup_command: null })).statusCode).toBe(404)
  })
})

describe('PATCH /api/projects/:key', () => {
  const register = () => app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
  const patch = (payload: unknown) =>
    app.inject({ method: 'PATCH', url: '/api/projects/PAY', payload: payload as object })

  it('refuses test_command as an unknown field and changes nothing', async () => {
    await register()
    const response = await patch({ test_command: 'npm run x' })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
    const commands = await app.inject({ method: 'GET', url: '/api/projects/PAY/test-commands' })
    expect(commands.json()).toMatchObject([{ command: 'npm test' }])
  })

  it.each([
    { name: 'seconds in range', value: 7200, status: 200 },
    { name: 'the least', value: 1, status: 200 },
    { name: 'the most', value: 86400, status: 200 },
    { name: 'zero', value: 0, status: 400 },
    { name: 'one over', value: 86401, status: 400 },
    { name: 'a fraction', value: 1.5, status: 400 },
  ])('AC9: test_timeout_seconds as $name answers $status', async ({ value, status }) => {
    await register()
    const response = await patch({ test_timeout_seconds: value })
    expect(response.statusCode).toBe(status)
    const shown = (await app.inject({ method: 'GET', url: '/api/projects' })).json()[0]
    expect(shown.test_timeout_seconds).toBe(status === 200 ? value : 1800)
    if (status === 400) expect(response.json().error).toBe('validation_error')
  })

  it('still clears the setup command', async () => {
    await register()
    expect((await patch({ setup_command: null })).statusCode).toBe(200)
  })
})

describe('test commands', () => {
  const register = (key = 'PAY') =>
    app.inject({
      method: 'POST',
      url: '/api/projects',
      payload:
        key === 'PAY'
          ? VALID
          : { ...VALID, key, repo_path: '/repos/other', github_repo: 'owner/other' },
    })
  const url = (suffix = '', key = 'PAY') => `/api/projects/${key}/test-commands${suffix}`
  const list = async (key = 'PAY') =>
    (await app.inject({ method: 'GET', url: url('', key) })).json() as {
      id: string
      name: string
      command: string
      is_default: boolean
    }[]
  const add = (payload: unknown, key = 'PAY') =>
    app.inject({ method: 'POST', url: url('', key), payload: payload as object })
  const patch = (id: string, payload: unknown, key = 'PAY') =>
    app.inject({ method: 'PATCH', url: url(`/${id}`, key), payload: payload as object })
  const idOf = async (name: string) => (await list()).find((c) => c.name === name)!.id

  beforeEach(async () => {
    await register()
  })

  it('lists by lower-case name on both routes, the default marked, and 404s an unknown key', async () => {
    await add({ name: 'unit', command: 'npm run unit' })
    await add({ name: 'Lint', command: 'npm run lint' })
    expect((await list()).map((c) => [c.name, c.is_default])).toEqual([
      ['Lint', false],
      ['tests', true],
      ['unit', false],
    ])
    const projects = (await app.inject({ method: 'GET', url: '/api/projects' })).json()
    expect(projects[0]).not.toHaveProperty('test_command')
    expect(projects[0].test_commands.map((c: { name: string }) => c.name)).toEqual([
      'Lint',
      'tests',
      'unit',
    ])
    expect((await app.inject({ method: 'GET', url: url('', 'NOPE') })).statusCode).toBe(404)
    expect((await add({ name: 'x', command: 'true' }, 'NOPE')).statusCode).toBe(404)
  })

  const refusals: [string, { name: string; command: string }, 'name' | 'command'][] = [
    ['a blank name', { name: '   ', command: 'true' }, 'name'],
    ['a 41-character name', { name: 'n'.repeat(41), command: 'true' }, 'name'],
    ['a name taken in other case', { name: 'TESTS', command: 'true' }, 'name'],
    ['a bad name and a bad command', { name: '', command: 'pnpm test' }, 'name'],
    ['a blank command', { name: 'unit', command: '  ' }, 'command'],
    ['a 501-character command', { name: 'unit', command: 'x'.repeat(501) }, 'command'],
    ['a command that does not resolve', { name: 'unit', command: 'pnpm test' }, 'command'],
  ]
  it.each(refusals)('refuses %s, naming the field', async (_name, body, field) => {
    const response = await add(body)
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'validation_error', details: { field } })
    expect(await list()).toHaveLength(1)
  })

  it('adds a trimmed, non-default command', async () => {
    const response = await add({ name: '  unit ', command: 'npm run unit' })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({
      name: 'unit',
      command: 'npm run unit',
      is_default: false,
    })
  })

  it('checks the name before it asks whether the command resolves', async () => {
    const asked: string[] = []
    const watching = await buildTestApp({
      repoInspector: {
        ...fakeInspector,
        commandExists: async (command) => {
          asked.push(command)
          return 'yes' as const
        },
      },
    })
    try {
      await watching.inject({ method: 'POST', url: '/api/projects', payload: VALID })
      asked.length = 0
      const response = await watching.inject({
        method: 'POST',
        url: url(),
        payload: { name: '', command: 'npm run unit' },
      })
      expect(response.statusCode).toBe(400)
      expect(asked).toEqual([])
    } finally {
      await watching.close()
    }
  })

  it('answers 400 on the name, never 500, when two adds race', async () => {
    let waiting = 0
    let release: () => void = () => undefined
    const both = new Promise<void>((resolve) => (release = resolve))
    const racing = await buildTestApp({
      repoInspector: {
        ...fakeInspector,
        commandExists: async () => {
          waiting += 1
          if (waiting >= 2) release()
          // Only the two adds below wait; registration's own checks come first.
          await Promise.race([both, new Promise((resolve) => setTimeout(resolve, 3000))])
          return 'yes' as const
        },
      },
    })
    try {
      await racing.inject({ method: 'POST', url: '/api/projects', payload: VALID })
      waiting = 0
      const send = () =>
        racing.inject({
          method: 'POST',
          url: url(),
          payload: { name: 'unit', command: 'npm run unit' },
        })
      const responses = await Promise.all([send(), send()])
      expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 400])
      const refused = responses.find((r) => r.statusCode === 400)!
      expect(refused.json()).toMatchObject({ details: { field: 'name' } })
      const commands = await racing.inject({ method: 'GET', url: url() })
      expect(commands.json().filter((c: { name: string }) => c.name === 'unit')).toHaveLength(1)
    } finally {
      await racing.close()
    }
  })

  it('makes a command the only default', async () => {
    await add({ name: 'unit', command: 'npm run unit' })
    const response = await patch(await idOf('unit'), { is_default: true })
    expect(response.statusCode).toBe(200)
    expect((await list()).filter((c) => c.is_default).map((c) => c.name)).toEqual(['unit'])
  })

  it.each([
    ['an empty body', {}],
    ['is_default false', { is_default: false }],
    ['an unknown field', { colour: 'blue' }],
  ])('refuses a patch of %s', async (_name, body) => {
    await add({ name: 'unit', command: 'npm run unit' })
    expect((await patch(await idOf('unit'), body)).statusCode).toBe(400)
  })

  it('changes nothing when one field is refused', async () => {
    await add({ name: 'unit', command: 'npm run unit' })
    const response = await patch(await idOf('unit'), { name: 'renamed', command: 'pnpm x' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ details: { field: 'command' } })
    expect((await list()).map((c) => c.name)).toContain('unit')
  })

  it('renames and edits a command, allowing its own name in other case', async () => {
    await add({ name: 'unit', command: 'npm run unit' })
    const response = await patch(await idOf('unit'), { name: 'UNIT', command: 'npm run u' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ name: 'UNIT', command: 'npm run u' })
  })

  it('answers 404 for a command of another project', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { ...VALID, key: 'OTH', repo_path: '/repos/other', github_repo: 'owner/other' },
    })
    const other = (await list('OTH'))[0]!.id
    expect((await patch(other, { name: 'x' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: url(`/${other}`) })).statusCode).toBe(404)
  })

  it('removes a command, resetting every task that chose it, Done included', async () => {
    const db = getTestDb()
    await add({ name: 'unit', command: 'npm run unit' })
    const id = await idOf('unit')
    const { id: projectId } = await db
      .selectFrom('projects')
      .select('id')
      .where('key', '=', 'PAY')
      .executeTakeFirstOrThrow()
    const tasks = []
    for (const [number, state] of [
      [1, 'ready'],
      [2, 'done'],
    ] as const)
      tasks.push(
        (
          await db
            .insertInto('tasks')
            .values({
              project_id: projectId,
              number,
              title: 'T',
              state,
              position: number,
              test_command_id: id,
              updated_at: new Date(),
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
      )
    const response = await app.inject({ method: 'DELETE', url: url(`/${id}`) })
    expect(response.statusCode).toBe(204)
    const rows = await db.selectFrom('tasks').select('test_command_id').execute()
    expect(rows.map((r) => r.test_command_id)).toEqual([null, null])
    expect(await list()).toHaveLength(1)
  })

  it('refuses to remove the default', async () => {
    const response = await app.inject({ method: 'DELETE', url: url(`/${await idOf('tests')}`) })
    expect(response.statusCode).toBe(409)
    expect(response.json().error).toBe('conflict')
    expect(await list()).toHaveLength(1)
  })

  it('publishes project.updated for each change, and task.updated for a reset task', async () => {
    const messages: { topic: string; key?: string; taskId?: string | null }[] = []
    const unsubscribe = app.bus.subscribe((message) => messages.push(message))
    try {
      const added = await add({ name: 'unit', command: 'npm run unit' })
      const id = added.json().id as string
      const db = getTestDb()
      const project = await db
        .selectFrom('projects')
        .select('id')
        .where('key', '=', 'PAY')
        .executeTakeFirstOrThrow()
      const task = await db
        .insertInto('tasks')
        .values({
          project_id: project.id,
          number: 1,
          title: 'T',
          state: 'ready',
          position: 1,
          test_command_id: id,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await patch(id, { name: 'unit2' })
      await patch(id, { is_default: true })
      await patch(await idOf('tests'), { is_default: true })
      await app.inject({ method: 'DELETE', url: url(`/${id}`) })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(messages.filter((m) => m.topic === 'project.updated')).toEqual(
        Array.from({ length: 5 }, () => ({ topic: 'project.updated', key: 'PAY' })),
      )
      expect(messages).toContainEqual({ topic: 'task.updated', taskId: task.id })
    } finally {
      unsubscribe()
    }
  })
})

describe('the project_links table', () => {
  const db = () => getTestDb()
  const make = async (key: string) => {
    const { id } = await db()
      .insertInto('projects')
      .values({
        key,
        name: key,
        github_repo: `owner/${key.toLowerCase()}`,
        base_branch: 'main',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await setProjectPath(db(), id, `/tmp/${key}`)
    return id
  }
  const link = (from: string, to: string) =>
    db().insertInto('project_links').values({ project_id: from, linked_project_id: to, note: 'n' })

  it('removes every link from or to a deleted project, and nothing else', async () => {
    const [a, b, c, d] = [
      await make('AAA'),
      await make('BBB'),
      await make('CCC'),
      await make('DDD'),
    ]
    await link(a, b).execute()
    await link(b, a).execute()
    await link(c, a).execute()
    await link(c, d).execute()
    await db().deleteFrom('projects').where('id', '=', a).execute()
    const left = await db()
      .selectFrom('project_links')
      .select(['project_id', 'linked_project_id'])
      .execute()
    expect(left).toEqual([{ project_id: c, linked_project_id: d }])
    const projects = await db().selectFrom('projects').select('id').execute()
    expect(projects.map((p) => p.id).sort()).toEqual([b, c, d].sort())
  })

  it('refuses a project linked to itself', async () => {
    const a = await make('AAA')
    await expect(link(a, a).execute()).rejects.toThrow()
  })
})

describe('links between projects', () => {
  const OTHER = {
    ...VALID,
    key: 'OTH',
    name: 'Other',
    repo_path: '/repos/other',
    github_repo: 'owner/other',
  }
  const link = (key: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/api/projects/${key}/links`, payload: payload as object })
  const unlink = (key: string, target: string) =>
    app.inject({ method: 'DELETE', url: `/api/projects/${key}/links/${target}` })
  const list = async () =>
    (await app.inject({ method: 'GET', url: '/api/projects' })).json() as {
      key: string
      links: { key: string; name: string; note: string }[]
    }[]

  beforeEach(async () => {
    await app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
    await app.inject({ method: 'POST', url: '/api/projects', payload: OTHER })
  })

  it('links one way, and lists the link under the project that references', async () => {
    const response = await link('PAY', { target: 'OTH', note: 'the kit' })
    expect(response.statusCode).toBe(201)
    const projects = await list()
    expect(projects.find((p) => p.key === 'PAY')?.links).toEqual([
      { key: 'OTH', name: 'Other', note: 'the kit' },
    ])
    expect(projects.find((p) => p.key === 'OTH')?.links).toEqual([])
  })

  it.each([
    ['itself', 'PAY'],
    ['an unknown project', 'NOPE'],
  ])('refuses a link to %s, naming target', async (_name, target) => {
    const response = await link('PAY', { target, note: 'n' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field: 'target' },
    })
  })

  it('refuses a link that exists', async () => {
    await link('PAY', { target: 'OTH', note: 'n' })
    const response = await link('PAY', { target: 'OTH', note: 'again' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ details: { field: 'target' } })
  })

  it.each([
    ['blank', '   '],
    ['empty', ''],
    ['501 characters', 'x'.repeat(501)],
  ])('refuses a %s note, creating nothing', async (_name, note) => {
    const response = await link('PAY', { target: 'OTH', note })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'validation_error', details: { field: 'note' } })
    expect((await list()).find((p) => p.key === 'PAY')?.links).toEqual([])
  })

  it('answers 404 for an unknown project', async () => {
    expect((await link('NOPE', { target: 'OTH', note: 'n' })).statusCode).toBe(404)
  })

  it('removes one link, leaving the reverse, and answers 404 the second time', async () => {
    await link('PAY', { target: 'OTH', note: 'a' })
    await link('OTH', { target: 'PAY', note: 'b' })
    expect((await unlink('PAY', 'OTH')).statusCode).toBe(204)
    const projects = await list()
    expect(projects.find((p) => p.key === 'PAY')?.links).toEqual([])
    expect(projects.find((p) => p.key === 'OTH')?.links).toEqual([
      { key: 'PAY', name: 'Payments', note: 'b' },
    ])
    expect((await unlink('PAY', 'OTH')).statusCode).toBe(404)
  })
})

describe('batch_suggest', () => {
  const post = () => app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
  const patch = (payload: unknown) =>
    app.inject({ method: 'PATCH', url: '/api/projects/PAY', payload: payload as object })
  const list = async () => (await app.inject({ method: 'GET', url: '/api/projects' })).json()

  it('is whole for a new project, and listed', async () => {
    expect((await post()).json().batch_suggest).toBe('whole')
    expect((await list())[0]).toMatchObject({ batch_suggest: 'whole' })
  })

  it.each([
    ['one', 200],
    ['whole', 200],
    ['all', 400],
    ['', 400],
  ])('PATCH %j answers %i', async (value, status) => {
    await post()
    const response = await patch({ batch_suggest: value })
    expect(response.statusCode).toBe(status)
    if (status === 200) expect((await list())[0]).toMatchObject({ batch_suggest: value })
    else {
      expect(response.json().error).toBe('validation_error')
      expect(JSON.stringify(response.json())).toContain('batch_suggest')
      expect((await list())[0]).toMatchObject({ batch_suggest: 'whole' })
    }
  })

  it('is set beside the setup command in one PATCH', async () => {
    await post()
    const response = await patch({ batch_suggest: 'one', setup_command: null })
    expect(response.json()).toMatchObject({ batch_suggest: 'one', setup_command: null })
  })
})

// AC10: a command the server could not check, for want of a shell, is never called unresolvable.
describe('a command checked with no shell to check it with', () => {
  const register = (payload: object = {}) =>
    app.inject({ method: 'POST', url: '/api/projects', payload: { ...VALID, ...payload } })

  it.each([
    {
      name: 'the setup command at registration',
      send: () => register({ setup_command: 'noshell install' }),
      field: 'setup_command',
    },
    {
      name: 'a change of the setup command',
      send: async () => {
        await register()
        return app.inject({
          method: 'PATCH',
          url: '/api/projects/PAY',
          payload: { setup_command: 'noshell install' },
        })
      },
      field: 'setup_command',
    },
    {
      name: 'a test command added',
      send: async () => {
        await register()
        return app.inject({
          method: 'POST',
          url: '/api/projects/PAY/test-commands',
          payload: { name: 'unit', command: 'noshell run unit' },
        })
      },
      field: 'command',
    },
  ])('AC10: $name is refused as no_shell on its field', async ({ send, field }) => {
    const response = await send()
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field, reason: 'no_shell' },
    })
  })
})

// AC6, AC19: paths are compared as folders, by the rules of the OS the server runs on.
describe('a repository path as a folder', () => {
  /** A disk where each folder is found whatever the case on Windows, as the disk holds it. */
  const windowsDisk: PathRules = {
    platform: 'win32',
    stat: (path) =>
      ['d:\\repos\\pay', 'd:\\repos\\other'].includes(path.toLowerCase()) ? 'directory' : null,
    realpath: (path) => {
      const found = ['D:\\repos\\pay', 'D:\\repos\\other'].find(
        (folder) => folder.toLowerCase() === path.toLowerCase(),
      )
      if (found === undefined) throw new Error(`ENOENT: ${path}`)
      return found
    },
  }
  const gitEverywhere: RepoInspector = {
    inspect: async () => ({ isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] }),
    commandExists: async () => 'yes',
  }
  let windows: FastifyInstance
  beforeAll(async () => {
    windows = await buildTestApp({ repoInspector: gitEverywhere, paths: windowsDisk })
  })
  afterAll(async () => windows.close())
  const register = (target: FastifyInstance, key: string, repo_path: string) =>
    target.inject({ method: 'POST', url: '/api/projects', payload: { ...VALID, key, repo_path } })

  it('stores the folder as the disk holds it, whatever was typed', async () => {
    const response = await register(windows, 'PAY', 'd:/Repos/Pay/')
    expect(response.statusCode).toBe(201)
    expect(response.json().repo_path).toBe('D:\\repos\\pay')
  })

  it('AC6: refuses on Windows another spelling of a folder a project has, naming it', async () => {
    expect((await register(windows, 'PAY', 'D:\\repos\\pay')).statusCode).toBe(201)
    const again = await register(windows, 'TWO', 'd:/Repos/Pay')
    expect(again.statusCode).toBe(400)
    expect(again.json()).toMatchObject({
      details: { field: 'repo_path', reason: 'taken', key: 'PAY' },
    })
  })

  it('AC6: accepts on Ubuntu two paths that differ only in case', async () => {
    const linux = await buildTestApp({ repoInspector: gitEverywhere })
    try {
      expect((await register(linux, 'PAY', '/repos/pay')).statusCode).toBe(201)
      expect((await register(linux, 'TWO', '/repos/Pay')).statusCode).toBe(201)
    } finally {
      await linux.close()
    }
  })

  it.each([
    { name: 'a trailing separator', stored: '/repos/pay/', typed: '/repos/pay' },
    { name: 'a path that no longer resolves', stored: '/gone/pay', typed: '/gone/pay' },
  ])('AC19: refuses as taken a path stored before this change with $name', async (row) => {
    const linux = await buildTestApp({
      repoInspector: gitEverywhere,
      paths: { ...ANY_FOLDER, stat: (path) => (path.startsWith('/repos') ? 'directory' : null) },
    })
    try {
      await seedProject(getTestDb(), { key: 'OLD', repo_path: row.stored })
      const response = await register(linux, 'NEW', row.typed)
      expect(response.statusCode).toBe(400)
      expect(response.json()).toMatchObject({
        details: { field: 'repo_path', reason: 'taken', key: 'OLD' },
      })
    } finally {
      await linux.close()
    }
  })

  it.each([
    { name: 'not absolute on Windows', path: '/Users/me/pay', reason: 'not_absolute' },
    { name: 'no folder there', path: 'D:\\repos\\gone', reason: 'not_a_directory' },
  ])('refuses a path $name, with its reason', async ({ path, reason }) => {
    const response = await register(windows, 'PAY', path)
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ details: { field: 'repo_path', reason } })
  })

  it('refuses a folder that is not a git repository as not_git', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { ...VALID, repo_path: '/repos/missing' },
    })
    expect(response.json()).toMatchObject({ details: { field: 'repo_path', reason: 'not_git' } })
  })
})

// AIDP-263 R4, R5: a project's path changes when nothing of it is in flight.
describe('a change of repo_path', () => {
  /** Folders and what is in them; every one but `/repos/plain` is a git repository. */
  const repos: Record<string, { isGitRepo: boolean; remotes: string[] }> = {
    '/repos/pay': { isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] },
    '/repos/moved': { isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] },
    '/repos/plain': { isGitRepo: false, remotes: [] },
    '/repos/fork': { isGitRepo: true, remotes: ['git@github.com:someone/fork.git'] },
    '/repos/bare': { isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] },
  }
  /** In `/repos/bare` nothing resolves; elsewhere everything but `pnpm …` does. */
  const inspector: RepoInspector = {
    inspect: async (path) => repos[path] ?? { isGitRepo: false, remotes: [] },
    commandExists: async (command, cwd) =>
      cwd === '/repos/bare' || command.startsWith('pnpm') ? 'no' : 'yes',
  }
  let moving: FastifyInstance
  beforeAll(async () => {
    moving = await buildTestApp({ repoInspector: inspector })
  })
  afterAll(async () => moving.close())
  const patch = (payload: object) =>
    moving.inject({ method: 'PATCH', url: '/api/projects/PAY', payload })
  const stored = async () =>
    (
      await getTestDb()
        .selectFrom('project_paths')
        .innerJoin('projects', 'projects.id', 'project_paths.project_id')
        .select('project_paths.repo_path')
        .where('projects.key', '=', 'PAY')
        .where('project_paths.machine_id', '=', TEST_MACHINE_ID)
        .executeTakeFirstOrThrow()
    ).repo_path
  const auth = { authorization: `Bearer ${TEST_RUNNER_KEY}` }

  it('AC7: takes a valid new path, and the next claim carries it', async () => {
    const { taskId } = await seedQueuedRun(getTestDb(), { projectKey: 'PAY' })
    // The seeded run is in flight: end it, change the path, then queue a run after the change.
    await getTestDb().updateTable('runs').set({ status: 'cancelled', queued_at: null }).execute()
    const response = await patch({ repo_path: '/repos/moved/' })
    expect(response.statusCode).toBe(200)
    expect(response.json().repo_path).toBe('/repos/moved')
    await getTestDb()
      .transaction()
      .execute((trx) => queueDeliveryRun(trx, taskId, 1, new Date()))
    const claim = await moving.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: auth,
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
    expect(claim.json().work.run.project.repo_path).toBe('/repos/moved')
  })

  it('answers with the project as it is when the path is the same one', async () => {
    await seedProject(getTestDb(), { key: 'PAY', repo_path: '/repos/pay' })
    const response = await patch({ repo_path: '/repos/pay/' })
    expect(response.statusCode).toBe(200)
    expect(response.json().repo_path).toBe('/repos/pay')
  })

  it.each([
    { name: 'not a git repository', path: '/repos/plain', reason: 'not_git' },
    { name: 'a remote of another repository', path: '/repos/fork', reason: 'remote_mismatch' },
    { name: 'the setup command not resolving there', path: '/repos/bare', reason: 'setup_command' },
  ])('AC8: refuses $name on repo_path, changing nothing', async ({ path, reason }) => {
    const project = await seedProject(getTestDb(), { key: 'PAY', repo_path: '/repos/pay' })
    await getTestDb()
      .updateTable('projects')
      .set({ setup_command: 'npm ci' })
      .where('id', '=', project.id)
      .execute()
    const response = await patch({ repo_path: path })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field: 'repo_path', reason },
    })
    expect(await stored()).toBe('/repos/pay')
  })

  it('AC8: refuses a test command not resolving there, naming it', async () => {
    await seedProject(getTestDb(), {
      key: 'PAY',
      repo_path: '/repos/pay',
      test_command: 'pnpm test',
    })
    const response = await patch({ repo_path: '/repos/moved' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      details: { field: 'repo_path', reason: 'test_command', name: expect.any(String) },
    })
    expect(await stored()).toBe('/repos/pay')
  })

  /** One run of task PAY-3 in the given state, and optionally a help on that task. */
  async function inFlight(row: {
    kind: 'delivery' | 'spec' | 'title'
    status: 'queued' | 'running' | 'paused' | 'blocked' | 'succeeded' | 'failed' | 'cancelled'
    pending?: 'cleanup'
    help?: 'queued' | 'running' | 'succeeded'
  }): Promise<void> {
    const project = await seedProject(getTestDb(), { key: 'PAY', repo_path: '/repos/pay' })
    const task = await seedTask(getTestDb(), project.id, { state: 'running', number: 3 })
    await getTestDb()
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: row.kind,
        number: 1,
        // A delivery run is always of a spec version.
        spec_version: row.kind === 'delivery' ? 1 : null,
        status: row.status,
        queued_at: row.pending === 'cleanup' || row.status === 'queued' ? new Date() : null,
        pending: row.pending ?? null,
      })
      .execute()
    if (row.help === undefined) return
    const helpRun = await getTestDb()
      .insertInto('runs')
      .values({ task_id: task.id, kind: 'help', number: 1, status: 'succeeded' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await getTestDb()
      .insertInto('helps')
      .values({
        run_id: helpRun.id,
        approval_id: null,
        decision: 'spec_review',
        subject: JSON.stringify({ spec_version: 1 }),
        mode: 'restate',
        status: row.help,
      })
      .execute()
  }

  it.each([
    { name: 'a delivery run queued', kind: 'delivery' as const, status: 'queued' as const },
    { name: 'a spec run running', kind: 'spec' as const, status: 'running' as const },
    { name: 'a delivery run paused', kind: 'delivery' as const, status: 'paused' as const },
    { name: 'a delivery run blocked', kind: 'delivery' as const, status: 'blocked' as const },
    { name: 'a title run running', kind: 'title' as const, status: 'running' as const },
    {
      name: 'a cancelled run whose cleanup is still queued',
      kind: 'delivery' as const,
      status: 'cancelled' as const,
      pending: 'cleanup' as const,
    },
    {
      name: 'a help queued',
      kind: 'delivery' as const,
      status: 'failed' as const,
      help: 'queued' as const,
    },
    {
      name: 'a help running',
      kind: 'delivery' as const,
      status: 'failed' as const,
      help: 'running' as const,
    },
  ])('AC9: refuses with run_in_flight while $name, yet takes the setup command', async (row) => {
    await inFlight(row)
    const response = await patch({ repo_path: '/repos/moved' })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: 'conflict',
      details: { reason: 'run_in_flight', task: 'PAY-3' },
    })
    expect(await stored()).toBe('/repos/pay')
    expect((await patch({ setup_command: 'npm ci' })).statusCode).toBe(200)
  })

  it.each([
    { name: 'succeeded', kind: 'delivery' as const, status: 'succeeded' as const },
    { name: 'failed', kind: 'delivery' as const, status: 'failed' as const },
    {
      name: 'cancelled, its cleanup claimed',
      kind: 'delivery' as const,
      status: 'cancelled' as const,
    },
    {
      name: 'failed, with a finished help',
      kind: 'delivery' as const,
      status: 'failed' as const,
      help: 'succeeded' as const,
    },
  ])('AC9: takes the change when the only run is $name', async (row) => {
    await inFlight(row)
    const response = await patch({ repo_path: '/repos/moved' })
    expect(response.statusCode).toBe(200)
    expect(await stored()).toBe('/repos/moved')
  })
})

describe('how many runs go at once, and what their containers are given', () => {
  const post = () => app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
  const patch = (payload: unknown) =>
    app.inject({ method: 'PATCH', url: '/api/projects/PAY', payload: payload as object })
  const stored = async () => (await app.inject({ method: 'GET', url: '/api/projects' })).json()[0]
  const DEFAULTS = { run_limit: 1, run_image: null, container_env: [] as string[] }

  it('starts a new project at one run, the default image and no names (AC1)', async () => {
    expect((await post()).json()).toMatchObject(DEFAULTS)
    expect(await stored()).toMatchObject(DEFAULTS)
  })

  it.each<[unknown, number]>([
    [1, 200],
    [10, 200],
    [0, 400],
    [11, 400],
    [1.5, 400],
    ['2', 400],
    [null, 400],
  ])('PATCH run_limit %j answers %i (AC1)', async (value, status) => {
    await post()
    const response = await patch({ run_limit: value })
    expect(response.statusCode).toBe(status)
    if (status === 200) {
      expect(response.json().run_limit).toBe(value)
      expect((await stored()).run_limit).toBe(value)
    } else {
      expect(response.json().error).toBe('validation_error')
      expect(JSON.stringify(response.json())).toContain('run_limit')
      expect((await stored()).run_limit).toBe(1)
    }
  })

  it.each<[string | null]>([['ghcr.io/acme/board-run:2'], [null]])(
    'stores the image %j (AC2)',
    async (image) => {
      await post()
      expect((await patch({ run_image: 'acme/first' })).statusCode).toBe(200)
      const response = await patch({ run_image: image })
      expect(response.statusCode).toBe(200)
      expect((await stored()).run_image).toBe(image)
    },
  )

  it.each(['-v', 'a b', ''])('refuses the image %j', async (image) => {
    await post()
    const response = await patch({ run_image: image })
    expect(response.statusCode).toBe(400)
    expect(JSON.stringify(response.json())).toContain('run_image')
  })

  it('stores the names alone, once each (AC2)', async () => {
    await post()
    const response = await patch({ container_env: ['NPM_TOKEN', '_x1', 'NPM_TOKEN'] })
    expect(response.statusCode).toBe(200)
    expect((await stored()).container_env).toEqual(['NPM_TOKEN', '_x1'])
  })

  it.each([
    'a b',
    '1X',
    'runner_key',
    'SECRETS_KEY',
    'DATABASE_URL',
    'PORT',
    'BOARD_X',
    'claude_code_oauth_token',
    'ANTHROPIC_API_KEY',
    'GH_TOKEN',
    'github_token',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
    'Path',
    'HOME',
    'CLAUDE_CONFIG_DIR',
    'NODE_OPTIONS',
    'GIT_CONFIG_COUNT',
    'DOCKER_HOST',
  ])('refuses the name %j and names it (AC2)', async (name) => {
    await post()
    const response = await patch({ container_env: ['NPM_TOKEN', name] })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field: 'container_env', name },
    })
    expect((await stored()).container_env).toEqual([])
  })

  it('refuses a 51st name and names it (AC2)', async () => {
    await post()
    const names = Array.from({ length: 51 }, (_, index) => `NAME_${index}`)
    const response = await patch({ container_env: names })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'validation_error',
      details: { field: 'container_env', name: 'NAME_50' },
    })
    expect((await stored()).container_env).toEqual([])
  })
})

describe('PATCH /api/projects/:key claude sign-in (AC5)', () => {
  const patch = (key: string, payload: object) =>
    app.inject({ method: 'PATCH', url: `/api/projects/${key}`, payload })

  async function accountId(): Promise<string> {
    const row = await getTestDb()
      .insertInto('claude_accounts')
      .values({ name: 'Work', token_enc: 'x' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  it('chooses an account, refuses a mismatch, and clears it with machine', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    const id = await accountId()
    const chosen = await patch('PAY', { claude_signin: 'account', claude_account_id: id })
    expect(chosen.statusCode).toBe(200)
    expect(chosen.json()).toMatchObject({
      claude_signin: 'account',
      claude_account: { id, name: 'Work' },
    })
    for (const payload of [
      { claude_signin: 'account' },
      { claude_signin: 'machine', claude_account_id: id },
      { claude_signin: 'account', claude_account_id: '00000000-0000-4000-8000-000000000000' },
    ]) {
      const refused = await patch('PAY', payload)
      expect(refused.statusCode).toBe(400)
      expect(refused.json()).toMatchObject({ details: { field: 'claude_account_id' } })
    }
    const machine = await patch('PAY', { claude_signin: 'machine' })
    expect(machine.json()).toMatchObject({ claude_signin: 'machine', claude_account: null })
  })

  it('gives a project registered through the API no choice', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/projects', payload: VALID })
    expect(response.json()).toMatchObject({ claude_signin: null, claude_account: null })
  })
})

describe('spec lessons', () => {
  const base = (key: string) => `/api/projects/${key}/lessons`
  const add = (key: string, payload: object) =>
    app.inject({ method: 'POST', url: base(key), payload })
  const edit = (key: string, id: string, payload: object) =>
    app.inject({ method: 'PATCH', url: `${base(key)}/${id}`, payload })
  const remove = (key: string, id: string) =>
    app.inject({ method: 'DELETE', url: `${base(key)}/${id}` })
  async function lessons(key: string): Promise<{ id: string; text: string }[]> {
    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    return list.json().find((project: { key: string }) => project.key === key).lessons
  }
  const texts = async (key: string) => (await lessons(key)).map((lesson) => lesson.text)
  async function added(key: string, text: string): Promise<string> {
    const response = await add(key, { text })
    expect(response.statusCode).toBe(201)
    return response.json().id
  }

  it('adds trimmed lessons, listed in order under their project alone', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    await seedProject(getTestDb(), { key: 'OTH' })
    const first = await add('PAY', { text: '  Name the file.\nAnd the line.  ' })
    expect(first.statusCode).toBe(201)
    expect(first.json()).toEqual({ id: expect.any(String), text: 'Name the file.\nAnd the line.' })
    const second = await add('PAY', { text: ' Zebra, then apple. ' })
    expect(second.statusCode).toBe(201)
    expect(await lessons('PAY')).toEqual([first.json(), second.json()])
    expect(await lessons('OTH')).toEqual([])
  })

  const REFUSED = [
    { name: 'an empty text', payload: { text: '' }, field: 'text' },
    { name: 'a text of spaces', payload: { text: '   ' }, field: 'text' },
    { name: '501 characters', payload: { text: 'a'.repeat(501) }, field: 'text' },
    { name: 'an extra field', payload: { text: 'Fine.', extra: true }, field: undefined },
  ]
  it.each(REFUSED)('refuses $name on an add and an edit', async ({ payload, field }) => {
    await seedProject(getTestDb(), { key: 'PAY' })
    const id = await added('PAY', 'Kept.')
    for (const response of [await add('PAY', payload), await edit('PAY', id, payload)]) {
      expect(response.statusCode).toBe(400)
      expect(response.json().error).toBe('validation_error')
      if (field !== undefined) expect(response.json().details).toMatchObject({ field })
    }
    expect(await texts('PAY')).toEqual(['Kept.'])
  })

  it('accepts 500 characters padded with spaces', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    const long = 'a'.repeat(500)
    const id = await added('PAY', `  ${long}  `)
    const edited = await edit('PAY', id, { text: ` ${'b'.repeat(500)} ` })
    expect(edited.statusCode).toBe(200)
    expect(await texts('PAY')).toEqual(['b'.repeat(500)])
  })

  it('refuses a 31st lesson, another project still taking one', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    await seedProject(getTestDb(), { key: 'OTH' })
    for (let n = 1; n <= 30; n++) await added('PAY', `Lesson ${n}`)
    const refused = await add('PAY', { text: 'One more.' })
    expect(refused.statusCode).toBe(400)
    expect(refused.json()).toMatchObject({
      error: 'validation_error',
      details: { field: 'text', reason: 'lesson_limit' },
    })
    expect(await texts('PAY')).toHaveLength(30)
    await added('OTH', 'Another.')
  })

  it('keeps an edited lesson in its place', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    const first = await added('PAY', 'One')
    const second = await added('PAY', 'Two')
    await added('PAY', 'Three')
    const edited = await edit('PAY', second, { text: ' Two, edited ' })
    expect(edited.statusCode).toBe(200)
    expect(edited.json()).toEqual({ id: second, text: 'Two, edited' })
    expect((await remove('PAY', first)).statusCode).toBe(204)
    expect(await texts('PAY')).toEqual(['Two, edited', 'Three'])
  })

  it('answers 404 for an unknown lesson or another project’s', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    await seedProject(getTestDb(), { key: 'OTH' })
    const id = await added('PAY', 'Kept.')
    const unknown = '00000000-0000-4000-8000-000000000000'
    const wrong = [
      { key: 'PAY', id: unknown },
      { key: 'PAY', id: 'not-a-uuid' },
      { key: 'OTH', id },
      { key: 'ZZZ', id },
    ]
    for (const row of wrong) {
      for (const response of [
        await edit(row.key, row.id, { text: 'Changed.' }),
        await remove(row.key, row.id),
      ]) {
        expect(response.statusCode).toBe(404)
        expect(response.json().message).not.toContain('Route')
      }
    }
    expect((await add('ZZZ', { text: 'Fine.' })).statusCode).toBe(404)
    expect(await texts('PAY')).toEqual(['Kept.'])
  })
})
