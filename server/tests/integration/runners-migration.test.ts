import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, createProject, createUser, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'
import { FAILURE_CAUSES } from '../../src/shared/vocabulary.js'

// Read as text: the web workspace is outside this one's type check.
const labels = readFileSync(new URL('../../../web/src/failure-labels.ts', import.meta.url), 'utf8')

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

const REMOVAL_CAUSES = ['runner_removed', 'member_removed'] as const

async function failedRun(): Promise<string> {
  const owner = await createUser('owner@example.com')
  const projectId = await createProject('PAY', owner.id)
  const task = await sql<{ id: string }>`
    insert into tasks (project_id, number, title, state, position, updated_at)
    values (${projectId}, 1, 'A', 'failed', 1, now()) returning id`.execute(getTestDb())
  const run = await sql<{ id: string }>`
    insert into runs (task_id, kind, number, status, spec_version)
    values (${task.rows[0]!.id}, 'delivery', 1, 'failed', 1) returning id`.execute(getTestDb())
  return run.rows[0]!.id
}

describe('034 runners', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  it('takes a runner, its project and the two removal causes after the previous migration', async () => {
    expect((await migrator().migrateTo('033_mockups')).error).toBeUndefined()
    const runId = await failedRun()
    expect((await migrator().migrateToLatest()).error).toBeUndefined()

    const runner = await sql<{ id: string }>`
      insert into runners (owner_id, name, key_hash, all_projects)
      select id, 'laptop', 'hash-1', false from users where email = 'owner@example.com'
      returning id`.execute(getTestDb())
    await sql`insert into runner_projects (runner_id, project_id)
      select ${runner.rows[0]!.id}, id from projects`.execute(getTestDb())
    for (const cause of REMOVAL_CAUSES) {
      await sql`insert into run_failures (run_id, final, cause, reason)
        values (${runId}, false, ${cause}, 'removed')`.execute(getTestDb())
    }
    // A name is the owner's once among the runners not removed, whatever its case.
    await expect(
      sql`insert into runners (owner_id, name, key_hash, all_projects)
        select id, 'LAPTOP', 'hash-2', true from users where email = 'owner@example.com'`.execute(
        getTestDb(),
      ),
    ).rejects.toThrow(/runners_owner_name/)
  })

  it('names both causes in the board list and the web labels', () => {
    for (const cause of REMOVAL_CAUSES) {
      expect(FAILURE_CAUSES).toContain(cause)
      expect(labels).toMatch(new RegExp(`^ {2}${cause}: '.+',`, 'm'))
    }
  })
})
