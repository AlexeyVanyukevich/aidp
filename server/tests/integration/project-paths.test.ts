import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  closeTestDb,
  createRunner,
  addMember,
  createUser,
  getTestDb,
  resetDb,
  TEST_RUNNER_KEY,
} from './helpers.js'
import { seedProject, seedQueuedRun, seedRunningRun, setProjectPath } from './fixtures.js'
import { addMockupRun } from './mockups-world.js'
import type { RepoInspector } from '../../src/modules/projects/repo-inspector.js'
import type { RepoKeeper } from '../../src/modules/projects/repo-keeper.js'
import { realPathRules } from '../../src/modules/projects/repo-path.js'

const db = () => getTestDb()
const runner = { authorization: `Bearer ${TEST_RUNNER_KEY}` }

const inspector: RepoInspector = {
  async inspect() {
    return { isGitRepo: true, remotes: ['git@github.com:owner/pay.git'] }
  },
  async commandExists() {
    return 'yes'
  },
}
/** A keeper that clones nothing: the folder is `<home>/repos/<KEY>`, as the real one names it. */
const keeperIn = (home: string): RepoKeeper => ({
  folder: (key) => join(home, 'repos', key),
  ensure: async (key) => join(home, 'repos', key),
  inBase: async (path, _base, check) => check(path),
})

let root: string
const homes = { a: '', b: '' }
let a: FastifyInstance
let b: FastifyInstance
let hosted: FastifyInstance

const machineApp = (machineId: string, home: string) =>
  buildTestApp({
    config: { machineId, home },
    repoInspector: inspector,
    repoKeeper: keeperIn(home),
  })

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aidp-paths-')))
  homes.a = join(root, 'home-a')
  homes.b = join(root, 'home-b')
  a = await machineApp('a', homes.a)
  b = await machineApp('b', homes.b)
  hosted = await buildTestApp({
    config: { machineId: 'a', home: homes.a, authMode: 'hosted' },
    repoInspector: inspector,
    repoKeeper: keeperIn(homes.a),
  })
})
beforeEach(resetDb)
afterAll(async () => {
  await a.close()
  await b.close()
  await hosted.close()
  await closeTestDb()
  rmSync(root, { recursive: true, force: true })
})

/** A project that has a row for the machines given, and none for any other. */
async function seedOn(key: string, rows: Record<string, string>) {
  const project = await seedProject(db(), { key })
  await db().deleteFrom('project_paths').where('project_id', '=', project.id).execute()
  for (const [machine, path] of Object.entries(rows)) {
    await setProjectPath(db(), project.id, path, machine)
  }
  return project
}
const rowsOf = async (key: string) =>
  db()
    .selectFrom('project_paths')
    .innerJoin('projects', 'projects.id', 'project_paths.project_id')
    .select(['project_paths.machine_id', 'project_paths.repo_path'])
    .where('projects.key', '=', key)
    .orderBy('project_paths.machine_id')
    .execute()
const listed = async (app: FastifyInstance, key: string) =>
  (await app.inject({ method: 'GET', url: '/api/projects' }))
    .json()
    .find((project: { key: string }) => project.key === key)
const register = (app: FastifyInstance, payload: object) =>
  app.inject({ method: 'POST', url: '/api/projects', payload })
const BODY = { name: 'Pay', github_repo: 'owner/pay', base_branch: 'main' }

describe('AC4: a project’s path on each machine', () => {
  it('shows each machine its own row, else the board’s clone', async () => {
    await seedOn('PAY', { a: '/w/pay' })
    expect(await listed(a, 'PAY')).toMatchObject({ repo_path: '/w/pay', repo_kept: false })
    expect(await listed(b, 'PAY')).toMatchObject({
      repo_path: join(homes.b, 'repos', 'PAY'),
      repo_kept: true,
    })
  })
})

describe('AC5: registering with a path', () => {
  it('compares only the rows of the machine that registers', async () => {
    await seedOn('XX', { a: '/w/x' })
    const second = await register(b, { ...BODY, key: 'YY', repo_path: '/w/x' })
    expect(second.statusCode).toBe(201)
    expect(await rowsOf('YY')).toEqual([{ machine_id: 'b', repo_path: '/w/x' }])
    const refused = await register(a, { ...BODY, key: 'ZZ', repo_path: '/w/x' })
    expect(refused.statusCode).toBe(400)
    expect(refused.json().details).toMatchObject({ reason: 'taken', key: 'XX' })
    expect(await rowsOf('ZZ')).toEqual([])
  })
})

describe('AC6: the board’s clone counts as a path of the machine that has no row', () => {
  it('refuses the kept folder as written and as its real path, per machine', async () => {
    const link = join(root, 'link')
    const real = join(root, 'real-home')
    mkdirSync(join(real, 'repos', 'KK'), { recursive: true })
    symlinkSync(real, link, 'junction')
    mkdirSync(join(homes.b, 'repos', 'KK'), { recursive: true })
    await seedOn('KK', { b: '/elsewhere/kk' })
    const onA = await buildTestApp({
      config: { machineId: 'a', home: link },
      repoInspector: inspector,
      repoKeeper: keeperIn(link),
      paths: realPathRules,
    })
    const onB = await buildTestApp({
      config: { machineId: 'b', home: homes.b },
      repoInspector: inspector,
      repoKeeper: keeperIn(homes.b),
      paths: realPathRules,
    })
    try {
      expect(join(link, 'repos', 'KK')).not.toBe(join(real, 'repos', 'KK'))
      for (const path of [join(link, 'repos', 'KK'), join(real, 'repos', 'KK')]) {
        const refused = await register(onA, { ...BODY, key: 'ZZ', repo_path: path })
        expect(refused.statusCode).toBe(400)
        expect(refused.json().details).toMatchObject({ reason: 'taken', key: 'KK' })
      }
      expect(await rowsOf('ZZ')).toEqual([])
      const accepted = await register(onB, {
        ...BODY,
        key: 'ZZ',
        repo_path: join(homes.b, 'repos', 'KK'),
      })
      expect(accepted.statusCode).toBe(201)
    } finally {
      await onA.close()
      await onB.close()
    }
  })
})

describe('AC7: registering without a path', () => {
  it('writes no row and shows the board’s clone', async () => {
    const response = await register(a, { ...BODY, key: 'NW' })
    expect(response.statusCode).toBe(201)
    expect(await rowsOf('NW')).toEqual([])
    expect(await listed(a, 'NW')).toMatchObject({
      repo_path: join(homes.a, 'repos', 'NW'),
      repo_kept: true,
    })
  })
})

describe('AC8: changing the path of one machine', () => {
  it('sets, keeps and removes the row of the answering machine only', async () => {
    await seedOn('PAY', { a: '/w/a' })
    const patch = (payload: object) =>
      b.inject({ method: 'PATCH', url: '/api/projects/PAY', payload })
    expect((await patch({ repo_path: '/w/b' })).statusCode).toBe(200)
    expect(await rowsOf('PAY')).toEqual([
      { machine_id: 'a', repo_path: '/w/a' },
      { machine_id: 'b', repo_path: '/w/b' },
    ])
    expect((await patch({ repo_path: '/w/b' })).json()).toMatchObject({ repo_path: '/w/b' })
    expect(await rowsOf('PAY')).toHaveLength(2)
    const removed = await patch({ repo_path: null })
    expect(removed.json()).toMatchObject({ repo_kept: true })
    expect(await rowsOf('PAY')).toEqual([{ machine_id: 'a', repo_path: '/w/a' }])
  })

  it('refuses while a run of the project is in flight, on whichever machine', async () => {
    const project = await seedOn('PAY', { a: '/w/a' })
    await seedQueuedRun(db(), { projectId: project.id })
    const refused = await b.inject({
      method: 'PATCH',
      url: '/api/projects/PAY',
      payload: { repo_path: '/w/b' },
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().details).toMatchObject({ reason: 'run_in_flight' })
    expect(await rowsOf('PAY')).toEqual([{ machine_id: 'a', repo_path: '/w/a' }])
  })
})

interface ClaimKind {
  name: string
  /** Seeds the work, for the project `PAY` linked to `ZLC` where the kind carries links. */
  seed(pay: string, zlc: string): Promise<void>
  claim(app: FastifyInstance): Promise<Record<string, any>>
  project(answer: Record<string, any>): Record<string, any>
  links?(answer: Record<string, any>): Record<string, any>[]
  /** The fields of the answer this kind carries. */
  fields: string[]
}

/** The key a claim carries: the hosted board's runner key, else the shared one. */
let hostedAuth: { authorization: string } | undefined
const post = async (app: FastifyInstance, url: string) =>
  (
    await app.inject({
      method: 'POST',
      url,
      headers: app === hosted && hostedAuth !== undefined ? hostedAuth : runner,
      payload: { runner_id: 'r1', wait_ms: 0 },
    })
  ).json()

const KINDS: ClaimKind[] = [
  {
    name: 'start',
    async seed(pay) {
      await seedQueuedRun(db(), { projectId: pay })
    },
    claim: (app) => post(app, '/api/runner/claim'),
    project: (answer) => answer.work.run.project,
    links: (answer) => answer.work.run.links,
    fields: ['repo_path', 'repo_kept'],
  },
  {
    name: 'resume',
    async seed(pay) {
      const run = await seedRunningRun(db(), { projectId: pay })
      await db()
        .updateTable('runs')
        .set({ status: 'queued', pending: 'resume', queued_at: new Date() })
        .where('id', '=', run.runId)
        .execute()
      await db()
        .updateTable('phases')
        .set({ status: 'paused' })
        .where('id', '=', run.phaseId)
        .execute()
    },
    claim: (app) => post(app, '/api/runner/claim'),
    project: (answer) => answer.work.run.project,
    links: (answer) => answer.work.run.links,
    fields: ['repo_path', 'repo_kept'],
  },
  {
    name: 'cleanup',
    async seed(pay) {
      const run = await seedRunningRun(db(), { projectId: pay })
      await db()
        .updateTable('runs')
        .set({
          status: 'cancelled',
          pending: 'cleanup',
          queued_at: new Date(),
          worktree_path: '/wt',
        })
        .where('id', '=', run.runId)
        .execute()
    },
    claim: (app) => post(app, '/api/runner/claim'),
    project: (answer) => answer.work.run,
    fields: ['repo_path'],
  },
  {
    name: 'decision help',
    async seed(pay) {
      const card = await seedQueuedRun(db(), { projectId: pay, state: 'failed' })
      await db()
        .updateTable('runs')
        .set({ status: 'failed', queued_at: null })
        .where('id', '=', card.runId)
        .execute()
      const asked = await a.inject({
        method: 'POST',
        url: `/api/tasks/${card.taskId}/helps`,
        payload: { decision: 'stopped_run', mode: 'recommend' },
      })
      expect(asked.statusCode).toBe(201)
    },
    claim: (app) => post(app, '/api/runner/helps/claim'),
    project: (answer) => answer.help.decision_work,
    links: (answer) => answer.help.decision_work.links,
    fields: ['repo_path', 'repo_kept'],
  },
  {
    name: 'ideas',
    async seed(pay) {
      await db()
        .insertInto('runs')
        .values({
          task_id: null,
          project_id: pay,
          kind: 'ideas',
          number: 1,
          status: 'queued',
          queued_at: new Date(),
        })
        .execute()
    },
    claim: (app) => post(app, '/api/runner/ideas/claim'),
    project: (answer) => answer.ideas.project,
    links: (answer) => answer.ideas.links,
    fields: ['repo_path', 'repo_kept'],
  },
  {
    name: 'mockup',
    async seed(pay) {
      await addMockupRun(pay, { request: 'kits' })
    },
    claim: (app) => post(app, '/api/runner/mockups/claim'),
    project: (answer) => answer.mockup.project,
    links: (answer) => answer.mockup.links,
    fields: ['repo_path', 'repo_kept'],
  },
]

const OWN = { repo_path: '/w/pay', repo_kept: false }
const NONE = { repo_path: null, repo_kept: true }
const pick = (source: Record<string, any>, fields: string[]) =>
  Object.fromEntries(fields.map((field) => [field, source[field]]))

describe('AC9: what each claim says of the paths', () => {
  it.each(KINDS.flatMap((kind) => (['a', 'b'] as const).map((machine) => ({ kind, machine }))))(
    '$kind.name claimed on machine $machine',
    async ({ kind, machine }) => {
      const pay = await seedOn('PAY', { a: '/w/pay' })
      const zlc = await seedOn('ZLC', {})
      await db()
        .insertInto('project_links')
        .values({ project_id: pay.id, linked_project_id: zlc.id, note: 'kit' })
        .execute()
      await kind.seed(pay.id, zlc.id)
      const answer = await kind.claim(machine === 'a' ? a : b)
      const expectedProject = machine === 'a' ? OWN : NONE
      expect(pick(kind.project(answer), kind.fields)).toEqual(pick(expectedProject, kind.fields))
      if (kind.links !== undefined) {
        expect(kind.links(answer).map((link) => pick(link, kind.fields))).toEqual([
          pick(NONE, kind.fields),
        ])
      }
    },
  )
})

describe('AC12: a hosted board sends no path, whatever rows its machine has', () => {
  it.each(KINDS.map((kind) => ({ kind })))(
    '$kind.name claimed on a hosted board',
    async ({ kind }) => {
      const user = await createUser('r@x.io')
      const hostedRunner = await createRunner(user.id)
      hostedAuth = hostedRunner.auth
      const pay = await seedOn('PAY', { a: '/w/pay' })
      const zlc = await seedOn('ZLC', { a: '/w/zlc' })
      await addMember(pay.id, user.id)
      await addMember(zlc.id, user.id)
      await db()
        .insertInto('project_links')
        .values({ project_id: pay.id, linked_project_id: zlc.id, note: 'kit' })
        .execute()
      await kind.seed(pay.id, zlc.id)
      await db().updateTable('runs').set({ started_by: user.id }).execute()
      await db()
        .updateTable('runs')
        .set({ runner_id: hostedRunner.id })
        .where('runner_id', 'is not', null)
        .execute()
      const answer = await kind.claim(hosted)

      expect(kind.project(answer).repo_path).toBeNull()
      if (kind.links !== undefined) {
        const links = kind.links(answer)
        expect(links.length).toBeGreaterThan(0)
        for (const link of links) expect(link.repo_path).toBeNull()
      }
    },
  )
})
