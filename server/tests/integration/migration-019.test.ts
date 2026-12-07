import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

interface Ids {
  projectId: string
  taskId: string
  runId: string
  phaseId: string
}

async function fixture(): Promise<Ids> {
  const db = getTestDb()
  const project = await sql<{ id: string }>`
    insert into projects (key, name, repo_path, github_repo, base_branch)
    values ('PAY', 'Payments', '/tmp/pay', 'owner/pay', 'main') returning id`.execute(db)
  const projectId = project.rows[0]!.id
  const task = await sql<{ id: string }>`
    insert into tasks (project_id, number, title, state, position, updated_at)
    values (${projectId}, 1, 'A', 'running', 1, now()) returning id`.execute(db)
  const taskId = task.rows[0]!.id
  const run = await sql<{ id: string }>`
    insert into runs (task_id, kind, number, status, spec_version)
    values (${taskId}, 'delivery', 1, 'running', 1) returning id`.execute(db)
  const runId = run.rows[0]!.id
  const phase = await sql<{ id: string }>`
    insert into phases (id, run_id, name, attempt, agent, model, status, started_at) values (gen_random_uuid(), ${runId}, 'build', 1, 'builder', 'm', 'running', now()) returning id`.execute(
    db,
  )
  return { projectId, taskId, runId, phaseId: phase.rows[0]!.id }
}

const insert = (ids: Ids, number: number, extra: { kind?: string; related?: boolean } = {}) =>
  extra.kind === undefined
    ? sql`insert into proposals (run_id, phase_id, task_id, project_id, number, title, description_md, related)
        values (${ids.runId}, ${ids.phaseId}, ${ids.taskId}, ${ids.projectId}, ${number}, 'T', 'D', false)`.execute(
        getTestDb(),
      )
    : sql`insert into proposals (run_id, phase_id, task_id, project_id, number, title, description_md, related, kind, bearing_md, approval_id)
        values (${ids.runId}, ${ids.phaseId}, ${ids.taskId}, ${ids.projectId}, ${number}, 'T', 'D',
          ${extra.related ?? false}, ${extra.kind}, ${extra.related === true ? 'b' : null},
          ${extra.related === true ? sql`(select id from approval_requests limit 1)` : null})`.execute(
        getTestDb(),
      )

describe('migration 019', () => {
  it('sets every existing row to finding (AC5)', async () => {
    expect((await migrator().migrateTo('018_runs_continues_run')).error).toBeUndefined()
    const ids = await fixture()
    await insert(ids, 1)
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const { rows } = await sql<{ kind: string }>`select kind from proposals`.execute(getTestDb())
    expect(rows).toEqual([{ kind: 'finding' }])
  })

  it('rejects a related improvement and an unknown kind (AC5)', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await fixture()
    await sql`insert into approval_requests (run_id, kind, question, status)
      values (${ids.runId}, 'proposal', 'Q', 'open')`.execute(getTestDb())
    await insert(ids, 1, { kind: 'improvement' })
    await expect(insert(ids, 2, { kind: 'improvement', related: true })).rejects.toThrow()
    await expect(insert(ids, 3, { kind: 'other' })).rejects.toThrow()
    await insert(ids, 4, { kind: 'finding', related: true })
  })

  it('refuses down while an improvement exists, and drops the column otherwise (AC5)', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await fixture()
    await insert(ids, 1, { kind: 'improvement' })
    await insert(ids, 2, { kind: 'finding' })
    const refused = await migrator().migrateTo('018_runs_continues_run')
    expect(refused.error).toBeDefined()
    await sql`delete from proposals where kind = 'improvement'`.execute(getTestDb())
    expect((await migrator().migrateTo('018_runs_continues_run')).error).toBeUndefined()
    const { rows } = await sql`select 1 from information_schema.columns
      where table_name = 'proposals' and column_name = 'kind'`.execute(getTestDb())
    expect(rows).toHaveLength(0)
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })
})
