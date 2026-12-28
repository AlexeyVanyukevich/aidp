import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { targetRepository } from '../target-repo.js'
import {
  useScenarioBoard,
  PLAN,
  SAVE,
  api,
  builds,
  db,
  fleet,
  report,
  state,
  target,
  DESCRIPTION,
} from './harness.js'

// The scenario server answers for machine b; PAY has a row only for machine a.
useScenarioBoard(import.meta.filename, { machineId: 'b' })

/** Machine a's clone of PAY: a folder that does not exist here, and must stay absent. */
const OTHER_MACHINES_FOLDER = join(tmpdir(), 'machine-a-never-made', 'PAY')

let savedBase: string | undefined
let origins: string

beforeEach(async () => {
  origins = mkdtempSync(join(tmpdir(), 'machine-origins-'))
  const linked = targetRepository()
  for (const [repo, name] of [
    [target.remote, 'pay'],
    [linked.remote, 'zellige'],
  ] as const)
    execFileSync('git', ['clone', '--bare', repo, join(origins, 'owner', `${name}.git`)], {
      stdio: 'ignore',
    })
  savedBase = process.env.GIT_CLONE_BASE
  process.env.GIT_CLONE_BASE = origins

  const pay = await db
    .selectFrom('projects')
    .select('id')
    .where('key', '=', 'PAY')
    .executeTakeFirstOrThrow()
  await db.deleteFrom('project_paths').where('project_id', '=', pay.id).execute()
  await db
    .insertInto('project_paths')
    .values({ project_id: pay.id, machine_id: 'a', repo_path: OTHER_MACHINES_FOLDER })
    .execute()
  const zlc = await db
    .insertInto('projects')
    .values({ key: 'ZLC', name: 'Zellige', github_repo: 'owner/zellige', base_branch: 'main' })
    .returning('id')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('project_links')
    .values({ project_id: pay.id, linked_project_id: zlc.id, note: 'shared' })
    .execute()
})

afterEach(() => {
  if (savedBase === undefined) delete process.env.GIT_CLONE_BASE
  else process.env.GIT_CLONE_BASE = savedBase
})

describe('AC10: a machine with no row uses its own clone', () => {
  it('carries a spec run and the delivery run from its own clones to Review', async () => {
    const task = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
      title: 'Back off retries',
      description_md: DESCRIPTION,
    })
    await api('POST', `/api/tasks/${task.id}/actions/draft-spec`)
    const f = fleet({
      'spec-writer': [[SAVE]],
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })

    expect(await f.daemon().runOnce()).toBe('drafted')
    const [spec] = await api<{ id: string }[]>('GET', `/api/tasks/${task.id}/specs`)
    await api('POST', `/api/specs/${spec!.id}/approve`)
    expect(await f.daemon().runOnce()).toBe('review')

    expect(await state(task.id)).toBe('review')
    for (const key of ['PAY', 'ZLC'])
      expect(existsSync(join(f.home, 'repos', key, '.git'))).toBe(true)
    expect(existsSync(join(OTHER_MACHINES_FOLDER, '..'))).toBe(false)
  })
})
