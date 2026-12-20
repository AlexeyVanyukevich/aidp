import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

async function project(): Promise<{ projectId: string; taskId: string }> {
  const db = getTestDb()
  const p = await sql<{ id: string }>`
    insert into projects (key, name, repo_path, github_repo, base_branch)
    values ('ASK', 'Ask', '/tmp/ask', 'owner/ask', 'main') returning id`.execute(db)
  const projectId = p.rows[0]!.id
  const t = await sql<{ id: string }>`
    insert into tasks (project_id, number, title, state, position, updated_at)
    values (${projectId}, 1, 'A', 'running', 1, now()) returning id`.execute(db)
  return { projectId, taskId: t.rows[0]!.id }
}

interface RunRow {
  name: string
  task: boolean
  project: boolean
  kind: string
  note: string | null
  status: string
  ok: boolean
}

const runBase = { task: false, project: true, kind: 'ideas', note: null, status: 'queued' }
const runRows: RunRow[] = [
  { name: 'an ideas run with only a project', ...runBase, ok: true },
  {
    name: 'an ideas run with a note of 1,000 characters',
    ...runBase,
    note: 'x'.repeat(1000),
    ok: true,
  },
  { name: 'a run with neither a task nor a project', ...runBase, project: false, ok: false },
  { name: 'a run with both a task and a project', ...runBase, task: true, ok: false },
  {
    name: 'an ideas run with a note of 1,001 characters',
    ...runBase,
    note: 'x'.repeat(1001),
    ok: false,
  },
  {
    name: 'a delivery run with an ideas note',
    ...runBase,
    kind: 'delivery',
    task: true,
    project: false,
    note: 'n',
    ok: false,
  },
  {
    name: 'an ideas run with a task and no project',
    ...runBase,
    task: true,
    project: false,
    ok: false,
  },
]

async function insertRun(ids: { projectId: string; taskId: string }, row: RunRow, number = 1) {
  await sql`insert into runs (task_id, project_id, kind, number, status, spec_version, ideas_note, queued_at)
    values (${row.task ? ids.taskId : null}, ${row.project ? ids.projectId : null}, ${row.kind},
      ${number}, ${row.status}, ${row.kind === 'delivery' ? 1 : null}, ${row.note}, now())`.execute(
    getTestDb(),
  )
}

describe('migration 023', () => {
  it.each(runRows)('run: $name', async (row) => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    if (row.ok) await insertRun(ids, row)
    else await expect(insertRun(ids, row)).rejects.toThrow()
  })

  it('accepts a phase named ideas and refuses an unknown name', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!)
    const { rows } = await sql<{ id: string }>`select id from runs`.execute(getTestDb())
    const run = rows[0]!.id
    await sql`insert into phases (id, run_id, name, attempt, agent, model, status, started_at)
      values (gen_random_uuid(), ${run}, 'ideas', 1, 'ideas', 'sonnet', 'running', now())`.execute(
      getTestDb(),
    )
    await expect(
      sql`insert into phases (id, run_id, name, attempt, agent, model, status, started_at)
      values (gen_random_uuid(), ${run}, 'nope', 1, 'a', 'm', 'running', now())`.execute(
        getTestDb(),
      ),
    ).rejects.toThrow()
    await sql`update runs set current_phase = 'ideas'`.execute(getTestDb())
  })

  const proposalRows = [
    { name: 'an unrelated proposal with no task', related: false, workaround: null, ok: true },
    { name: 'a related proposal with no task', related: true, workaround: null, ok: false },
    { name: 'a workaround on a proposal with no task', related: false, workaround: 'w', ok: false },
  ]
  it.each(proposalRows)('proposal: $name', async (row) => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!)
    const { rows } = await sql<{ id: string }>`select id from runs`.execute(getTestDb())
    const insert = sql`insert into proposals (run_id, phase_id, task_id, project_id, number, title,
        description_md, related, bearing_md, workaround_md)
      values (${rows[0]!.id}, null, null, ${ids.projectId}, 1, 'T', 'D', ${row.related},
        ${row.related ? 'b' : null}, ${row.workaround})`.execute(getTestDb())
    if (row.ok) await insert
    else await expect(insert).rejects.toThrow()
  })

  it('allows one ideas run in flight per project, and another after it ended', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!, 1)
    await expect(insertRun(ids, runRows[0]!, 2)).rejects.toThrow()
    await sql`update runs set status = 'running'`.execute(getTestDb())
    await expect(insertRun(ids, runRows[0]!, 2)).rejects.toThrow()
    await sql`update runs set status = 'failed'`.execute(getTestDb())
    await insertRun(ids, runRows[0]!, 2)
  })

  it('refuses down while an ideas run exists, and undoes itself otherwise', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!)
    expect((await migrator().migrateTo('022_repo_kept')).error).toBeDefined()
    const { rows: kept } = await sql`select 1 from runs where kind = 'ideas'`.execute(getTestDb())
    expect(kept).toHaveLength(1)
    await sql`delete from runs`.execute(getTestDb())
    expect((await migrator().migrateTo('022_repo_kept')).error).toBeUndefined()
    await expect(
      sql`insert into runs (task_id, kind, number, status, spec_version)
        values (${ids.taskId}, 'ideas', 1, 'queued', null)`.execute(getTestDb()),
    ).rejects.toThrow()
    await expect(
      sql`insert into phases (id, run_id, name, attempt, agent, model, status, started_at)
        values (gen_random_uuid(), gen_random_uuid(), 'ideas', 1, 'a', 'm', 'running', now())`.execute(
        getTestDb(),
      ),
    ).rejects.toThrow()
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  it('refuses down while a proposal with no task exists', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!)
    const { rows } = await sql<{ id: string }>`select id from runs`.execute(getTestDb())
    await sql`insert into proposals (run_id, task_id, project_id, number, title, description_md, related)
      values (${rows[0]!.id}, null, ${ids.projectId}, 1, 'T', 'D', false)`.execute(getTestDb())
    expect((await migrator().migrateTo('022_repo_kept')).error).toBeDefined()
  })
})
