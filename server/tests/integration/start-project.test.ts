import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  builtinUserId,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { setProjectPath } from './fixtures.js'
import type { TaskState } from '../../src/shared/vocabulary.js'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

let root: string
let home: string
let origins: string
let app: FastifyInstance

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aidp-start-')))
  home = join(root, 'home')
  origins = join(root, 'origins')
  app = await buildTestApp({ config: { home, cloneBase: origins } })
})
beforeEach(async () => {
  await resetDb()
  rmSync(home, { recursive: true, force: true })
  rmSync(origins, { recursive: true, force: true })
  mkdirSync(origins)
})
afterAll(async () => {
  await app.close()
  await closeTestDb()
  rmSync(root, { recursive: true, force: true })
})

type Files = Record<string, string>

function write(directory: string, files: Files): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), text)
  }
}

/** A working copy of `bare` to push from, as another machine would. */
function elsewhere(bare: string): string {
  const work = mkdtempSync(join(root, 'elsewhere-'))
  git(work, 'clone', '-c', 'core.autocrlf=false', bare, '.')
  return work
}

/** One commit with `files` (none: an empty tree) pushed to `branch`. */
function push(bare: string, branch: string, files: Files): void {
  const work = elsewhere(bare)
  const exists = git(work, 'ls-remote', '--heads', 'origin', branch) !== ''
  git(work, 'checkout', ...(exists ? [branch] : ['--orphan', branch]))
  write(work, files)
  git(work, 'add', '-A')
  git(work, 'commit', '--allow-empty', '-m', 'files')
  git(work, 'push', 'origin', `HEAD:${branch}`)
}

let made = 0
/** A bare origin holding `branches`, each one commit of its files. */
function origin(branches: Record<string, Files> = {}): string {
  made += 1
  const bare = join(origins, 'owner', `r${made}.git`)
  mkdirSync(bare, { recursive: true })
  git(bare, 'init', '--bare', '-b', 'main')
  for (const [branch, files] of Object.entries(branches)) push(bare, branch, files)
  return bare
}

/** A clone the owner keeps of `bare`. */
function clone(bare: string): string {
  const directory = mkdtempSync(join(root, 'clone-'))
  git(directory, 'clone', '-c', 'core.autocrlf=false', bare, '.')
  return directory
}

function commit(directory: string, files: Files): void {
  write(directory, files)
  git(directory, 'add', '-A')
  git(directory, 'commit', '-m', 'local')
}

/** A project row with one default test command, over `repoPath`. */
async function project(
  repoPath: string,
  overrides: { key?: string; owner?: string; kept?: string } = {},
): Promise<string> {
  const key = overrides.key ?? 'NEW'
  const id = await createProject(key, overrides.owner ?? (await builtinUserId()), repoPath)
  await getTestDb()
    .updateTable('projects')
    .set({
      setup_command: 'npm ci',
      ...(overrides.kept === undefined ? {} : { github_repo: overrides.kept }),
    })
    .where('id', '=', id)
    .execute()
  if (overrides.kept !== undefined) await setProjectPath(getTestDb(), id, null)
  await getTestDb()
    .insertInto('project_test_commands')
    .values({ project_id: id, name: 'tests', command: 'npm test', is_default: true })
    .execute()
  return id
}

async function startTask(projectId: string, state: TaskState, number = 1): Promise<void> {
  await getTestDb()
    .insertInto('tasks')
    .values({
      project_id: projectId,
      number,
      title: 'Start the project',
      state,
      position: number,
      start: true,
      updated_at: new Date(),
    })
    .execute()
  await getTestDb()
    .updateTable('projects')
    .set({ next_task_number: number + 1 })
    .where('id', '=', projectId)
    .execute()
}

const read = (key = 'NEW') => app.inject({ method: 'GET', url: `/api/projects/${key}/start` })
const post = (description: string, key = 'NEW') =>
  app.inject({
    method: 'POST',
    url: `/api/projects/${key}/start`,
    payload: { description_md: description },
  })

const tasks = () => getTestDb().selectFrom('tasks').selectAll().execute()

/** Everything a read of the clone must leave as it was: refs, the index and the working tree. */
function snapshot(directory: string) {
  const files: Record<string, string> = {}
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const path = join(folder, entry.name)
      if (entry.isDirectory()) walk(path)
      else files[relative(directory, path)] = readFileSync(path, 'base64')
    }
  }
  walk(directory)
  const index = join(directory, '.git', 'index')
  return {
    refs: git(directory, 'for-each-ref'),
    head: readFileSync(join(directory, '.git', 'HEAD'), 'utf8'),
    index: existsSync(index) ? readFileSync(index, 'base64') : '',
    files,
  }
}

/** Ages a tracked file's time, so a status that took git's locks would rewrite the index. */
function ageFile(path: string): void {
  if (existsSync(path)) utimesSync(path, new Date(2000, 0, 1), new Date(2000, 0, 1))
}

const NONE = { branches: [], task: null, unpushed: null }

const ORIGINS: {
  name: string
  bare: () => string
  state: string
  branches?: string[]
}[] = [
  { name: 'no branch', bare: () => origin(), state: 'offered' },
  { name: 'a base with no files', bare: () => origin({ main: {} }), state: 'offered' },
  {
    name: 'a base with a readme, a licence and a gitignore',
    bare: () => origin({ main: { 'README.md': 'r', license: 'l', '.gitignore': 'x\n' } }),
    state: 'offered',
  },
  {
    name: 'a base with package.json',
    bare: () => origin({ main: { 'package.json': '{}' } }),
    state: 'has_code',
  },
  {
    name: 'a base with docs/README.md',
    bare: () => origin({ main: { 'docs/README.md': 'r' } }),
    state: 'has_code',
  },
  {
    name: 'only master and dev',
    bare: () => origin({ master: { 'README.md': 'r' }, dev: { 'README.md': 'r' } }),
    state: 'no_base',
    branches: ['dev', 'master'],
  },
]

describe('GET /api/projects/:key/start (AC2)', () => {
  it.each(ORIGINS)('gives $state for $name, and changes nothing in the clone', async (row) => {
    const bare = row.bare()
    const directory = clone(bare)
    // The base moves on, so a fetch that wrote origin/main would be seen.
    if (row.state !== 'no_base' && git(bare, 'for-each-ref') !== '')
      push(bare, 'main', { LICENSE: 'newer' })
    await project(directory)
    ageFile(join(directory, 'README.md'))
    const before = snapshot(directory)

    const response = await read()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ...NONE, state: row.state, branches: row.branches ?? [] })
    expect(snapshot(directory)).toEqual(before)
    expect(git(directory, 'for-each-ref', 'refs/aidp')).toBe('')
  })

  it('reads origin at the time of each request', async () => {
    const bare = origin({ main: {} })
    await project(clone(bare))
    expect((await read()).json().state).toBe('offered')
    push(bare, 'main', { 'app.js': 'x' })
    expect((await read()).json().state).toBe('has_code')
  })

  it('gives unknown when origin cannot be read', async () => {
    const bare = origin()
    await project(clone(bare))
    rmSync(bare, { recursive: true, force: true })
    expect((await read()).json()).toEqual({ ...NONE, state: 'unknown' })
  })

  it.each([
    { state: 'backlog', offered: 'open_task', task: 'NEW-1' },
    { state: 'failed', offered: 'open_task', task: 'NEW-1' },
    { state: 'done', offered: 'offered', task: null },
  ] as const)('gives $offered with a Start task in $state', async (row) => {
    const id = await project(clone(origin()))
    await startTask(id, row.state)
    expect((await read()).json()).toEqual({ ...NONE, state: row.offered, task: row.task })
  })

  it('is 404 for an unknown project', async () => {
    const response = await read('NOPE')
    expect(response.statusCode).toBe(404)
    expect(response.json().error).toBe('not_found')
    expect(response.json().message).toBe('No project NOPE')
  })
})

describe('POST /api/projects/:key/start (AC3)', () => {
  it('creates the task, drafts its spec and pushes nothing', async () => {
    const bare = origin()
    await project(clone(bare))

    const response = await post('A tool that counts words.')

    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({
      key: 'NEW-1',
      title: 'Start the project',
      description_md: 'A tool that counts words.',
      state: 'spec_draft',
      start: true,
      start_result: null,
    })
    const [task] = await tasks()
    expect(task).toMatchObject({ start: true, created_by: await builtinUserId() })
    expect(task!.start_settings).toEqual({
      setup: 'npm ci',
      tests: [{ name: 'tests', command: 'npm test', default: true }],
    })
    const runs = await getTestDb().selectFrom('runs').selectAll().execute()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ kind: 'spec', status: 'queued' })
    expect(git(bare, 'for-each-ref')).toBe('')

    const claim = await app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: { authorization: `Bearer ${TEST_RUNNER_KEY}` },
      payload: { runner_id: 'r1' },
    })
    expect(claim.json().work.run.start).toBe(true)
  })

  it('records the requester in hosted mode', async () => {
    const hosted = await buildTestApp({
      config: { home, cloneBase: origins, authMode: 'hosted' },
    })
    const user = await createUser('owner@x.io')
    await project(clone(origin()), { owner: user.id })
    const response = await hosted.inject({
      method: 'POST',
      url: '/api/projects/NEW/start',
      headers: { cookie: await signIn(hosted, user.email) },
      payload: { description_md: 'x' },
    })
    expect(response.statusCode).toBe(201)
    expect((await tasks())[0]!.created_by).toBe(user.id)
    const run = await getTestDb().selectFrom('runs').selectAll().executeTakeFirstOrThrow()
    expect(run.started_by).toBe(user.id)
    await hosted.close()
  })

  it.each([
    { name: 'blank', description: ' \n ' },
    { name: 'over 100,000 characters', description: 'x'.repeat(100_001) },
  ])('refuses a $name description and creates nothing', async ({ description }) => {
    await project(clone(origin()))
    const response = await post(description)
    expect(response.statusCode).toBe(400)
    expect(response.json().details).toEqual({ field: 'description_md' })
    expect(await tasks()).toEqual([])
  })

  it('refuses a body with another field', async () => {
    await project(clone(origin()))
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects/NEW/start',
      payload: { description_md: 'x', title: 'y' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toBe('validation_error')
  })

  it('answers 409 with the state of a project that is not offered', async () => {
    await project(clone(origin({ master: {} })))
    const response = await post('x')
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: 'conflict',
      details: { reason: 'not_offered', state: 'no_base', branches: ['master'], task: null },
    })
    expect(await tasks()).toEqual([])
  })

  it('creates one task for two posts at once', async () => {
    await project(clone(origin()))
    const answers = await Promise.all([post('a'), post('b')])
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([201, 409])
    expect(await tasks()).toHaveLength(1)
  })
})

interface Unpushed {
  branches: string[]
  paths: string[]
  more: boolean
}

interface OwnerRow {
  name: string
  /** What origin holds: nothing, or a base with only a readme. */
  base: 'empty' | 'readme' | 'code' | 'master'
  arrange: (directory: string, bare: string) => void
  state: string
  unpushed?: Unpushed
}

const BASES = {
  empty: (): Record<string, Files> => ({}),
  readme: (): Record<string, Files> => ({ main: { 'README.md': 'r' } }),
  code: (): Record<string, Files> => ({ main: { 'app.js': 'x' } }),
  master: (): Record<string, Files> => ({ master: { 'README.md': 'r' } }),
}

const unpushed = (branches: string[], paths: string[] = [], more = false): Unpushed => ({
  branches,
  paths,
  more,
})

/** A repository that starts on `main` whether or not origin has a commit. */
const onMain = (directory: string) => {
  git(directory, 'checkout', '-B', 'main')
}

const OWNER_ROWS: OwnerRow[] = (['empty', 'readme'] as const).flatMap((base): OwnerRow[] => [
  {
    name: `an unpushed commit on main over ${base}`,
    base,
    arrange: (directory) => {
      onMain(directory)
      commit(directory, { 'app.js': 'x' })
    },
    state: 'unpushed_code',
    unpushed: unpushed(['main']),
  },
  {
    name: `an unpushed commit on another branch over ${base}`,
    base,
    arrange: (directory) => {
      git(directory, 'checkout', '-b', 'feature/a')
      commit(directory, { 'app.js': 'x' })
    },
    state: 'unpushed_code',
    unpushed: unpushed(['feature/a']),
  },
  {
    name: `an unpushed commit on a detached HEAD over ${base}`,
    base,
    arrange: (directory) => {
      git(directory, 'checkout', '-b', 'gone')
      commit(directory, { 'app.js': 'x' })
      git(directory, 'checkout', '--detach')
      git(directory, 'branch', '-D', 'gone')
    },
    state: 'unpushed_code',
    unpushed: unpushed(['HEAD']),
  },
  {
    name: `an untracked code file over ${base}`,
    base,
    arrange: (directory) => write(directory, { 'src/app.js': 'x' }),
    state: 'unpushed_code',
    unpushed: unpushed([], ['src/app.js']),
  },
  {
    name: `a staged code file over ${base}`,
    base,
    arrange: (directory) => {
      write(directory, { 'app.js': 'x' })
      git(directory, 'add', 'app.js')
    },
    state: 'unpushed_code',
    unpushed: unpushed([], ['app.js']),
  },
  {
    name: `a changed code file over ${base}`,
    base,
    arrange: (directory) => {
      git(directory, 'checkout', '-b', 'board/x')
      commit(directory, { 'app.js': 'x' })
      write(directory, { 'app.js': 'y' })
    },
    state: 'unpushed_code',
    unpushed: unpushed([], ['app.js']),
  },
  {
    name: `only git-ignored files over ${base}`,
    base,
    arrange: (directory) => write(directory, { '.gitignore': 'secret.txt\n', 'secret.txt': 'x' }),
    state: 'offered',
  },
  {
    name: `only an untracked LICENSE over ${base}`,
    base,
    arrange: (directory) => write(directory, { LICENSE: 'x' }),
    state: 'offered',
  },
  {
    name: `only a board/ branch with code over ${base}`,
    base,
    arrange: (directory) => {
      git(directory, 'checkout', '-b', 'board/new-1-r1')
      commit(directory, { 'app.js': 'x' })
    },
    state: 'offered',
  },
  {
    name: `more than five paths over ${base}`,
    base,
    arrange: (directory) =>
      write(directory, Object.fromEntries([...'gfedcba'].map((n) => [`${n}.js`, 'x']))),
    state: 'unpushed_code',
    unpushed: unpushed([], ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'], true),
  },
])

OWNER_ROWS.push(
  {
    name: 'every commit on origin, one only on a branch moved on from elsewhere',
    base: 'readme',
    arrange: (directory, bare) => {
      git(directory, 'checkout', '-b', 'feature')
      commit(directory, { 'app.js': 'x' })
      git(directory, 'push', 'origin', 'feature')
      push(bare, 'feature', { 'more.js': 'y' })
      // The owner's clone forgets what it saw of origin's branch.
      git(directory, 'update-ref', '-d', 'refs/remotes/origin/feature')
    },
    state: 'offered',
  },
  { name: 'a base with code', base: 'code', arrange: () => {}, state: 'has_code' },
  {
    name: 'an origin without the base',
    base: 'master',
    arrange: (directory) => write(directory, { 'app.js': 'x' }),
    state: 'no_base',
  },
  {
    name: 'a removed clone folder',
    base: 'empty',
    arrange: (directory) => rmSync(directory, { recursive: true, force: true }),
    state: 'unknown',
  },
)

describe('a clone the owner keeps (AC24)', () => {
  it.each(OWNER_ROWS)('$name: $state', async (row) => {
    const bare = origin(BASES[row.base]())
    const directory = clone(bare)
    row.arrange(directory, bare)
    await project(directory)
    ageFile(join(directory, 'README.md'))
    const there = existsSync(directory)
    const before = there ? snapshot(directory) : null

    const answer = (await read()).json()

    expect(answer).toEqual({
      state: row.state,
      branches: row.state === 'no_base' ? ['master'] : [],
      task: null,
      unpushed: row.unpushed ?? null,
    })
    if (row.state === 'unpushed_code') {
      const response = await post('x')
      expect(response.statusCode).toBe(409)
      expect(response.json().details).toEqual({ reason: 'not_offered', ...answer })
      expect(await tasks()).toEqual([])
    }
    if (before !== null) expect(snapshot(directory)).toEqual(before)
  })

  it('never looks for unpushed code in a kept clone, made again when missing', async () => {
    origin()
    const bare = join(origins, 'owner', `r${made}.git`)
    const folder = join(home, 'repos', 'NEW')
    await project(folder, { kept: `owner/r${made}` })
    expect(existsSync(folder)).toBe(false)

    expect((await read()).json()).toEqual({ ...NONE, state: 'offered' })

    expect(existsSync(folder)).toBe(true)
    write(folder, { 'app.js': 'x' })
    expect((await read()).json()).toEqual({ ...NONE, state: 'offered' })
    expect(git(bare, 'for-each-ref')).toBe('')
  })
})
