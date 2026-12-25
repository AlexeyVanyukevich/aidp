import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

async function project(): Promise<string> {
  const row = await sql<{ id: string }>`
    insert into projects (key, name, repo_path, github_repo, base_branch)
    values ('PAY', 'Payments', '/tmp/pay', 'owner/pay', 'main') returning id`.execute(getTestDb())
  return row.rows[0]!.id
}

describe('032 project runs', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  it('gives a project the limit 1, and a claimed run the not-isolated mode', async () => {
    expect((await migrator().migrateTo('030_user_identities')).error).toBeUndefined()
    const projectId = await project()
    const task = await sql<{ id: string }>`
      insert into tasks (project_id, number, title, state, position, updated_at)
      values (${projectId}, 1, 'A', 'running', 1, now()) returning id`.execute(getTestDb())
    const taskId = task.rows[0]!.id
    await sql`insert into runs (task_id, kind, number, status, spec_version, started_at)
      values (${taskId}, 'delivery', 1, 'paused', 1, now())`.execute(getTestDb())
    await sql`insert into runs (task_id, kind, number, status, spec_version)
      values (${taskId}, 'delivery', 2, 'queued', 1)`.execute(getTestDb())
    expect((await migrator().migrateToLatest()).error).toBeUndefined()

    const settings = await sql<{ run_limit: number; run_image: string | null; names: string[] }>`
      select run_limit, run_image, container_env as names from projects`.execute(getTestDb())
    expect(settings.rows).toEqual([{ run_limit: 1, run_image: null, names: [] }])
    const runs = await sql<{ isolated: boolean | null }>`
      select isolated from runs order by number`.execute(getTestDb())
    expect(runs.rows).toEqual([{ isolated: false }, { isolated: null }])
  })

  it.each([0, 11])('refuses the limit %i', async (limit) => {
    await project()
    await expect(
      sql`update projects set run_limit = ${limit}`.execute(getTestDb()),
    ).rejects.toThrow(/projects_run_limit_range/)
  })
})
