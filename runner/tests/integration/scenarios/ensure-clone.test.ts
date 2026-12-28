import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  useScenarioBoard,
  PLAN,
  SAVE,
  api,
  approvedTask,
  builds,
  db,
  draftingTask,
  machineId,
  fleet as boardFleet,
  report,
  runs,
  target,
  task,
} from './harness.js'

useScenarioBoard(import.meta.filename)

// A kept project whose clone folder is gone is cloned again by the runner before its first git step.
let root: string
let origins: string
let kept: string
let savedBase: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ensure-clone-'))
  origins = join(root, 'origins')
  kept = join(root, 'repos', 'PAY')
  execFileSync('git', ['clone', '--bare', target.remote, join(origins, 'owner', 'pay.git')], {
    stdio: 'ignore',
  })
  savedBase = process.env.GIT_CLONE_BASE
  process.env.GIT_CLONE_BASE = origins
})
afterEach(() => {
  if (savedBase === undefined) delete process.env.GIT_CLONE_BASE
  else process.env.GIT_CLONE_BASE = savedBase
})

// The runner's home is the folder above `repos`, so a project with no row for this machine is
// the one whose clone the runner makes at `kept`.
const fleet = (script: object) => boardFleet(script, { BOARD_HOME: root })

const keep = async (changes: { github_repo?: string; own?: boolean } = {}) => {
  const { own, ...project } = changes
  const row = await db
    .updateTable('projects')
    .set({ github_repo: 'owner/pay', ...project })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db.deleteFrom('project_paths').where('project_id', '=', row.id).execute()
  if (own === true)
    await db
      .insertInto('project_paths')
      .values({ project_id: row.id, machine_id: machineId, repo_path: kept })
      .execute()
}

const cloned = () => existsSync(join(kept, '.git'))

const DELIVERY = () => ({
  planner: [[{ tool: 'save_plan', args: PLAN }]],
  builder: [builds('export const delays = [1, 2, 4]\n')],
  verifier: [[report('pass')]],
})

describe('AC10: the folder is made by git clone --no-checkout, and the run goes on', () => {
  it('for a delivery run', async () => {
    await keep()
    await approvedTask()
    expect(await fleet(DELIVERY()).daemon().runOnce()).toBe('review')
    expect(cloned()).toBe(true)
    expect(
      execFileSync('git', ['-C', kept, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }),
    ).toContain('owner/pay.git')
  })

  it('for a spec run', async () => {
    await keep()
    await draftingTask()
    expect(
      await fleet({ 'spec-writer': [[SAVE]] })
        .daemon()
        .runOnce(),
    ).toBe('drafted')
    expect(cloned()).toBe(true)
  })

  it('for a title run', async () => {
    await keep()
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title: 'R' })
    await api('POST', `/api/tasks/${created.id}/actions/rephrase-title`)
    const suggest = { tool: 'suggest_title', args: { title: 'Back off retries', reason: 'x' } }
    expect(
      await fleet({ 'title-writer': [[suggest]] })
        .daemon()
        .runTitleOnce(),
    ).toBe('suggested')
    expect(cloned()).toBe(true)
  })

  it('for a rephrase run', async () => {
    await keep()
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
      title: 'R',
      description_md: 'Retry webhooks.',
    })
    await api('POST', `/api/tasks/${created.id}/actions/rephrase`)
    const save = { tool: 'save_suggestion', args: { body_md: 'Retry with delays.' } }
    expect(
      await fleet({ rephraser: [[save]] })
        .daemon()
        .runTitleOnce(),
    ).toBe('suggested')
    expect(cloned()).toBe(true)
  })

  it('never for a project that is not kept, or one that does not say', async () => {
    await keep({ own: true })
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title: 'R' })
    await api('POST', `/api/tasks/${created.id}/actions/rephrase-title`)
    const suggest = { tool: 'suggest_title', args: { title: 'Back off retries', reason: 'x' } }
    expect(
      await fleet({ 'title-writer': [[suggest]] })
        .daemon()
        .runTitleOnce(),
    ).toBe('failed')
    expect(existsSync(kept)).toBe(false)
  })
})

describe('AC11: a clone that fails', () => {
  beforeEach(() => keep({ github_repo: 'owner/none' }))

  it.each([
    ['a delivery run', 'delivery'],
    ['a spec run', 'spec'],
  ])('blocks %s as step_failed with command git clone', async (_name, kind) => {
    const taskId = kind === 'delivery' ? await approvedTask() : await draftingTask()
    const f = fleet(kind === 'delivery' ? DELIVERY() : { 'spec-writer': [[SAVE]] })
    expect(await f.daemon().runOnce()).toBe('released')
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed', command: 'git clone', output: expect.stringMatching(/\S/) },
    })
    expect(existsSync(kept)).toBe(false)
  })

  it('fails a title run, quoting git’s output in the reason', async () => {
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title: 'R' })
    await api('POST', `/api/tasks/${created.id}/actions/rephrase-title`)
    expect(
      await fleet({ 'title-writer': [[]] })
        .daemon()
        .runTitleOnce(),
    ).toBe('failed')
    const [run] = await runs(created.id)
    expect(run).toMatchObject({ status: 'failed' })
    expect(run!.failure_reason).toMatch(/could not go on: .*owner\/none/s)
  })

  it('fails a rephrase run, quoting git’s output in the reason', async () => {
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
      title: 'R',
      description_md: 'Retry.',
    })
    await api('POST', `/api/tasks/${created.id}/actions/rephrase`)
    expect(
      await fleet({ rephraser: [[]] })
        .daemon()
        .runTitleOnce(),
    ).toBe('failed')
    const [run] = await runs(created.id)
    expect(run!.failure_reason).toMatch(/could not go on: .*owner\/none/s)
  })
})
