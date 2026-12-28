import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { HELP_SLOTS } from '../../../src/help.js'
import { runPaths } from '../../../src/run-steps.js'
import { targetRepository } from '../target-repo.js'
import {
  useScenarioBoard,
  SAVE,
  api,
  askCheck,
  backlogTask,
  db,
  machineId,
  draftingTask,
  fleet,
  helpsOf,
  rawLog,
  target,
  until,
} from './harness.js'

useScenarioBoard(import.meta.filename)

interface Ideas {
  requests: { id: string; status: string; reason: string | null }[]
  ideas: { title: string }[]
}

const ideas = () => api<Ideas>('GET', '/api/projects/PAY/ideas')
const request = () => api<{ id: string }>('POST', '/api/projects/PAY/ideas', {})
const latest = async () => (await ideas()).requests[0]

const IDEA = {
  tool: 'propose_task',
  args: {
    project: 'PAY',
    kind: 'improvement',
    title: 'Cap the retry delay',
    description_md:
      '**Where:** src/retry.ts\n**Found:** reading the delays\n**Idea:** cap them\n**Benefit:** 30 s saved on the last run',
    related: false,
  },
}

/** Links a second repository to PAY, so an ideas run has a linked checkout to make. */
async function linkRepository(): Promise<string> {
  const { repo } = targetRepository()
  const zlc = await db
    .insertInto('projects')
    .values({
      key: 'ZLC',
      name: 'Kit',
      github_repo: 'owner/kit',
      base_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('project_paths')
    .values({ project_id: zlc.id, machine_id: machineId, repo_path: repo })
    .execute()
  const pay = await db
    .selectFrom('projects')
    .select('id')
    .where('key', '=', 'PAY')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('project_links')
    .values({ project_id: pay.id, linked_project_id: zlc.id, note: 'the kit' })
    .execute()
  return repo
}

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })

/** What a run must leave alone in a repository: its commit, its changes and its worktrees. */
const snapshot = (repo: string) => [
  git(repo, 'rev-parse', 'HEAD'),
  git(repo, 'status', '--porcelain'),
  git(repo, 'worktree', 'list', '--porcelain'),
]

const leftovers = (home: string, runId: string) =>
  Object.values(runPaths(home, runId)).filter((path) => existsSync(path))

describe('the ideas run on the help lane', () => {
  it('waits while the lane has HELP_SLOTS helps running, then runs with no task (AC7)', async () => {
    const titles = Array.from({ length: HELP_SLOTS }, (_, i) => `Check ${i}`)
    const f = fleet({
      byTitle: Object.fromEntries(
        titles.map((title) => [title, { helper: [[{ sleep: 4_000 }, { exit: 1 }]] }]),
      ),
      ideas: [[IDEA]],
    })
    const tasks: string[] = []
    for (const title of titles) tasks.push(await backlogTask(title))
    for (const id of tasks) await askCheck(id)
    const running = async () =>
      (await Promise.all(tasks.map(helpsOf))).flat().filter((h) => h.status === 'running').length

    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await running()) === HELP_SLOTS, 'the lane to fill')
    await request()
    await new Promise((done) => setTimeout(done, 1_000))
    expect(await running()).toBe(HELP_SLOTS)
    expect((await latest())?.status).toBe('queued')

    await until(async () => (await latest())?.status === 'succeeded', 'the ideas run', 30_000)
    stop.abort()
    await loop
    expect((await ideas()).ideas.map((idea) => idea.title)).toEqual(['Cap the retry delay'])
    const call = f.calls().find((c) => c.agent === 'ideas')
    expect(call?.prompt).toContain('<project key="PAY">')
    expect(call?.prompt).not.toContain('<task')
  }, 60_000)

  it('is never claimed by a main lane, and does not hold one up (AC7)', async () => {
    const f = fleet({ 'spec-writer': [[SAVE]], ideas: [[{ sleep: 8_000 }]] })
    await request()
    expect(await f.daemon().runOnce()).toBe(false)
    expect((await latest())?.status).toBe('queued')

    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await latest())?.status === 'running', 'the ideas run to start')
    await draftingTask()
    expect(await f.daemon().runOnce()).not.toBe(false)
    expect(rawLog(f)).toContain('"agent":"spec-writer"')
    expect((await latest())?.status).toBe('running')
    await until(async () => (await latest())?.status === 'succeeded', 'the ideas run', 30_000)
    stop.abort()
    await loop
  }, 60_000)

  it.each([
    { name: 'ends well', steps: [IDEA], status: 'succeeded' },
    { name: 'ends in failure', steps: [{ exit: 1 }], status: 'failed' },
  ])(
    'removes its checkouts and run directory when it $name (AC10)',
    async ({ steps, status }) => {
      const linked = await linkRepository()
      const f = fleet({ ideas: [steps] })
      const before = [snapshot(target.repo), snapshot(linked)]
      const { id } = await request()
      const stop = new AbortController()
      const loop = f.daemon().helpLoop(stop.signal)
      await until(async () => (await latest())?.status === status, `the run ${status}`, 30_000)
      stop.abort()
      await loop

      expect(f.calls().find((c) => c.agent === 'ideas')?.prompt).toContain('ZLC')
      expect(leftovers(f.home, id)).toEqual([])
      expect([snapshot(target.repo), snapshot(linked)]).toEqual(before)
    },
    60_000,
  )

  it('fails, and is cleaned up, when a restart on moved code cuts it off (AC10)', async () => {
    const linked = await linkRepository()
    const f = fleet({ ideas: [[{ sleep: 20_000 }]] })
    const before = [snapshot(target.repo), snapshot(linked)]
    let code = 'v1'
    const old = f.daemonWith(
      { CLAIM_WAIT_MS: '500' },
      { fingerprint: () => code, exit: () => undefined, settle: async () => undefined },
    )
    const { id } = await request()
    const stop = new AbortController()
    const loop = old.loop(stop.signal)
    await until(
      async () => f.calls().some((c) => c.agent === 'ideas'),
      'the ideas process to start',
    )
    code = 'v2'
    await loop

    expect(await latest()).toMatchObject({ status: 'failed', reason: 'runner restarted' })
    expect(leftovers(f.home, id)).toEqual([])
    expect([snapshot(target.repo), snapshot(linked)]).toEqual(before)
  }, 60_000)
})
