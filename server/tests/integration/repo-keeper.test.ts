import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'
import { seedProject, seedQueuedRun } from './fixtures.js'
import { createRepoInspector } from '../../src/modules/projects/repo-inspector.js'
import { createRepoKeeper } from '../../src/modules/projects/repo-keeper.js'
import { realPathRules } from '../../src/modules/projects/repo-path.js'
import { readMigrationSiblings } from '../../src/modules/projects/migration-siblings.js'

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

/** A bare `owner/name.git` under the clone base, holding `files` on `main`. */
function makeOrigin(repo: string, files: Record<string, string> = { 'README.md': 'x' }): string {
  const bare = join(origins, `${repo}.git`)
  mkdirSync(bare, { recursive: true })
  git(bare, 'init', '--bare', '-b', 'main')
  pushFiles(bare, files)
  return bare
}

function pushFiles(bare: string, files: Record<string, string>): void {
  const work = mkdtempSync(join(root, 'work-'))
  git(work, 'clone', bare, '.')
  git(work, 'checkout', '-B', 'main')
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(work, name, '..'), { recursive: true })
    writeFileSync(join(work, name), text, { mode: 0o755 })
  }
  git(work, 'add', '.')
  git(work, 'commit', '-m', 'files')
  git(work, 'push', 'origin', 'HEAD:main')
}

const keptFolder = (key: string) => join(home, 'repos', key)
const worktrees = (key: string) =>
  git(keptFolder(key), 'worktree', 'list').trim().split('\n').length

const BODY = { key: 'PAY', name: 'Payments', github_repo: 'owner/pay', base_branch: 'main' }

let app: FastifyInstance
beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aidp-keeper-')))
  home = join(root, 'home')
  origins = join(root, 'origins')
  mkdirSync(origins)
  app = await buildTestApp({
    config: { home, cloneBase: origins },
    repoInspector: createRepoInspector(),
    paths: realPathRules,
  })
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

const register = (payload: object) => app.inject({ method: 'POST', url: '/api/projects', payload })
const patch = (payload: object) =>
  app.inject({ method: 'PATCH', url: '/api/projects/PAY', payload })
const addCommand = (command: string) =>
  app.inject({
    method: 'POST',
    url: '/api/projects/PAY/test-commands',
    payload: { name: `c-${command.length}-${Math.random()}`, command },
  })

describe('AC1: repo_kept on an existing project', () => {
  it('is false for a row made before the column', async () => {
    await seedProject(getTestDb(), { key: 'OLD' })
    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(list.json()).toEqual([expect.objectContaining({ key: 'OLD', repo_kept: false })])
  })
})

describe('registering a project the board keeps', () => {
  it('AC2: clones to <home>/repos/<KEY> and stores its real path', async () => {
    const bare = makeOrigin('owner/pay')
    const response = await register(BODY)
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({
      repo_kept: true,
      repo_path: realpathSync.native(keptFolder('PAY')),
    })
    expect(git(keptFolder('PAY'), 'remote', 'get-url', 'origin').trim()).toBe(
      `${origins}/owner/pay.git`,
    )
    expect(existsSync(bare)).toBe(true)
    expect(existsSync(join(keptFolder('PAY'), 'README.md'))).toBe(false)
  })

  it('AC4: a repository that cannot be cloned is refused, with nothing left', async () => {
    const response = await register(BODY)
    expect(response.statusCode).toBe(400)
    const { details } = response.json()
    expect(details).toMatchObject({ field: 'github_repo', reason: 'clone_failed' })
    expect(details.output.length).toBeGreaterThan(0)
    expect(await getTestDb().selectFrom('projects').selectAll().execute()).toEqual([])
    expect(existsSync(keptFolder('PAY'))).toBe(false)
  })

  it('AC5: refuses a folder that is not a clone of the repository as folder_in_use', async () => {
    makeOrigin('owner/pay')
    mkdirSync(keptFolder('PAY'), { recursive: true })
    const plain = await register(BODY)
    expect(plain.json().details).toMatchObject({ field: 'key', reason: 'folder_in_use' })

    rmSync(keptFolder('PAY'), { recursive: true })
    mkdirSync(keptFolder('PAY'), { recursive: true })
    git(keptFolder('PAY'), 'init')
    git(keptFolder('PAY'), 'remote', 'add', 'origin', 'git@github.com:someone/else.git')
    const elsewhere = await register(BODY)
    expect(elsewhere.json().details).toMatchObject({ field: 'key', reason: 'folder_in_use' })
  })

  it('AC5: reuses a folder whose origin is the repository, without cloning again', async () => {
    makeOrigin('owner/pay')
    git(root, 'clone', '--no-checkout', `${origins}/owner/pay.git`, keptFolder('PAY'))
    const marker = join(keptFolder('PAY'), '.git', 'marker')
    writeFileSync(marker, 'kept')
    const response = await register(BODY)
    expect(response.statusCode).toBe(201)
    expect(existsSync(marker)).toBe(true)
  })

  it('AC7: a setup command with an origin that has no such base is base_missing', async () => {
    makeOrigin('owner/pay')
    const response = await register({ ...BODY, base_branch: 'nope', setup_command: './run' })
    expect(response.statusCode).toBe(400)
    expect(response.json().details).toMatchObject({
      field: 'base_branch',
      reason: 'base_missing',
    })
    expect(await getTestDb().selectFrom('projects').selectAll().execute()).toEqual([])
  })

  it('AC7: without a setup command the registration succeeds', async () => {
    makeOrigin('owner/pay')
    expect((await register({ ...BODY, base_branch: 'nope' })).statusCode).toBe(201)
  })

  it('checks a setup command in the base of the origin', async () => {
    makeOrigin('owner/pay', { 'scripts/setup': '#!/bin/sh\n' })
    expect((await register({ ...BODY, setup_command: './scripts/setup' })).statusCode).toBe(201)
  })
})

describe('AC3: a path given', () => {
  it('registers with repo_kept false and the checks of a given path', async () => {
    const bare = makeOrigin('owner/pay')
    const clone = join(root, 'mine')
    git(root, 'clone', bare, clone)
    git(clone, 'remote', 'set-url', 'origin', 'git@github.com:owner/pay.git')
    const response = await register({ ...BODY, repo_path: clone })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({ repo_kept: false, repo_path: clone })
    const second = await register({ ...BODY, key: 'TWO', repo_path: clone })
    expect(second.json().details).toMatchObject({ reason: 'taken' })
    const plain = join(root, 'plain')
    mkdirSync(plain)
    const notGit = await register({ ...BODY, key: 'THR', repo_path: plain })
    expect(notGit.json().details).toMatchObject({ reason: 'not_git' })
    const other = join(root, 'other')
    git(root, 'clone', bare, other)
    git(other, 'remote', 'set-url', 'origin', 'git@github.com:owner/pay.git')
    const wrong = await register({ ...BODY, key: 'FOR', github_repo: 'a/b', repo_path: other })
    expect(wrong.json().details).toMatchObject({ reason: 'remote_mismatch' })
  })
})

describe('commands of a kept project', () => {
  beforeEach(async () => {
    makeOrigin('owner/pay')
    expect((await register(BODY)).statusCode).toBe(201)
  })

  it('AC6: resolves them in a fresh base and leaves no worktree behind', async () => {
    pushFiles(join(origins, 'owner/pay.git'), { 'scripts/check': '#!/bin/sh\n' })
    expect((await addCommand('./scripts/check')).statusCode).toBe(201)
    expect(worktrees('PAY')).toBe(1)
    const refused = await addCommand('./scripts/nowhere')
    expect(refused.statusCode).toBe(400)
    expect(refused.json().message).toMatch(/does not resolve/)
    expect(worktrees('PAY')).toBe(1)
    expect(git(keptFolder('PAY'), 'for-each-ref', 'refs/aidp').trim()).toBe('')
  })

  it('makes the clone again when its folder is gone, before the check', async () => {
    rmSync(keptFolder('PAY'), { recursive: true })
    expect((await addCommand('git')).statusCode).toBe(201)
    expect(existsSync(join(keptFolder('PAY'), '.git'))).toBe(true)
  })

  it('answers fetch_failed on the command when origin cannot be reached', async () => {
    rmSync(join(origins, 'owner/pay.git'), { recursive: true })
    const response = await addCommand('git')
    expect(response.statusCode).toBe(400)
    expect(response.json().details).toMatchObject({ field: 'command', reason: 'fetch_failed' })
    expect(worktrees('PAY')).toBe(1)
  })
})

describe('switching where the repository lives', () => {
  const own = () => {
    const clone = join(root, 'mine')
    if (!existsSync(clone)) {
      git(root, 'clone', `${origins}/owner/pay.git`, clone)
      git(clone, 'remote', 'set-url', 'origin', 'git@github.com:owner/pay.git')
    }
    return clone
  }
  beforeEach(() => {
    makeOrigin('owner/pay')
  })

  it('AC8: null moves a project with its own path to the kept clone', async () => {
    expect((await register({ ...BODY, repo_path: own() })).statusCode).toBe(201)
    const response = await patch({ repo_path: null })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      repo_kept: true,
      repo_path: realpathSync.native(keptFolder('PAY')),
    })
  })

  it('AC8: refuses while a run is queued, changing nothing', async () => {
    expect((await register({ ...BODY, repo_path: own() })).statusCode).toBe(201)
    const task = await getTestDb()
      .selectFrom('projects')
      .select('id')
      .where('key', '=', 'PAY')
      .executeTakeFirstOrThrow()
    await seedQueuedRun(getTestDb(), { projectId: task.id, number: 5 })
    const response = await patch({ repo_path: null })
    expect(response.statusCode).toBe(409)
    expect(response.json().details).toMatchObject({ reason: 'run_in_flight' })
    const row = await getTestDb()
      .selectFrom('projects')
      .select(['repo_kept', 'repo_path'])
      .where('key', '=', 'PAY')
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ repo_kept: false, repo_path: own() })
  })

  it('AC9: a path switches back, the clone stays, and null reuses it', async () => {
    expect((await register(BODY)).statusCode).toBe(201)
    const kept = realpathSync.native(keptFolder('PAY'))
    expect((await patch({ repo_path: kept })).json()).toMatchObject({ repo_kept: true })
    const away = await patch({ repo_path: own() })
    expect(away.json()).toMatchObject({ repo_kept: false, repo_path: own() })
    expect(existsSync(keptFolder('PAY'))).toBe(true)
    writeFileSync(join(keptFolder('PAY'), '.git', 'marker'), 'kept')
    const back = await patch({ repo_path: null })
    expect(back.json()).toMatchObject({ repo_kept: true, repo_path: kept })
    expect(existsSync(join(keptFolder('PAY'), '.git', 'marker'))).toBe(true)
  })

  it('refuses a switch to the kept clone when a test command does not resolve there', async () => {
    expect((await register({ ...BODY, repo_path: own() })).statusCode).toBe(201)
    await getTestDb().updateTable('project_test_commands').set({ command: './nowhere' }).execute()
    const response = await patch({ repo_path: null })
    expect(response.json().details).toMatchObject({
      field: 'repo_path',
      reason: 'test_command',
    })
    expect(worktrees('PAY')).toBe(1)
  })
})

describe('the keeper', () => {
  it('AC12: a --no-checkout clone lists the base branch’s siblings', async () => {
    makeOrigin('owner/pay', { 'db/001_a.sql': 'a', 'db/002_b.sql': 'b' })
    const keeper = createRepoKeeper({ home, cloneBase: origins })
    const path = await keeper.ensure('PAY', 'owner/pay')
    const siblings = await readMigrationSiblings(
      { worktreePath: null, repoPath: path, baseBranch: 'main' },
      'db/003_c.sql',
    )
    expect(siblings.siblings.sort()).toEqual(['001_a.sql', '002_b.sql'])
  })
})
