import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrationMachine } from './fixtures.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

async function project(): Promise<string> {
  const p = await sql<{ id: string }>`
    with p as (
      insert into projects (key, name, github_repo, base_branch)
      values ('MOK', 'Mock', 'owner/mok', 'main') returning id),
    r as (
      insert into project_paths (project_id, machine_id, repo_path)
      select id, ${migrationMachine()}, '/tmp/mok' from p)
    select id from p`.execute(getTestDb())
  return p.rows[0]!.id
}

interface RunRow {
  name: string
  kind: string
  request: string | null
  note: string | null
  /** The constraint that refuses the row; null when it inserts. */
  refusedBy: string | null
}

const runRows: RunRow[] = [
  { name: 'a kits run', kind: 'mockup', request: 'kits', note: null, refusedBy: null },
  { name: 'a kits run with a note', kind: 'mockup', request: 'kits', note: 'n', refusedBy: null },
  { name: 'a draw run', kind: 'mockup', request: 'draw', note: null, refusedBy: null },
  {
    name: 'a mockup run with no request',
    kind: 'mockup',
    request: null,
    note: null,
    refusedBy: 'runs_mockup_shape',
  },
  {
    name: 'a mockup run with an unknown request',
    kind: 'mockup',
    request: 'x',
    note: null,
    refusedBy: 'runs_mockup_shape',
  },
  {
    name: 'a draw run with a note',
    kind: 'mockup',
    request: 'draw',
    note: 'n',
    refusedBy: 'runs_mockup_shape',
  },
  {
    name: 'an ideas run with a request',
    kind: 'ideas',
    request: 'kits',
    note: null,
    refusedBy: 'runs_mockup_shape',
  },
]

const insertRun = (projectId: string, row: RunRow, status = 'queued', number = 1) =>
  sql`insert into runs (task_id, project_id, kind, number, status, mockup_request, mockup_note, queued_at)
    values (null, ${projectId}, ${row.kind}, ${number}, ${status}, ${row.request}, ${row.note}, now())`.execute(
    getTestDb(),
  )

describe('migration 033', () => {
  it.each(runRows)('run: $name', async (row) => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const id = await project()
    if (row.refusedBy === null) await insertRun(id, row)
    else await expect(insertRun(id, row)).rejects.toThrow(row.refusedBy)
  })

  it('allows one mockup run in flight per project, and another after it ended', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const id = await project()
    await insertRun(id, runRows[0]!)
    await expect(insertRun(id, runRows[2]!, 'queued', 2)).rejects.toThrow('runs_mockup_in_flight')
    await sql`update runs set status = 'failed'`.execute(getTestDb())
    await insertRun(id, runRows[2]!, 'queued', 2)
  })

  it('accepts a mockup phase and a mockup decision help', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const id = await project()
    await insertRun(id, runRows[0]!)
    const run = (await sql<{ id: string }>`select id from runs`.execute(getTestDb())).rows[0]!.id
    await sql`update runs set current_phase = 'mockup'`.execute(getTestDb())
    await sql`insert into phases (id, run_id, name, attempt, agent, model, status, started_at)
      values (gen_random_uuid(), ${run}, 'mockup', 1, 'mockup', 'sonnet', 'running', now())`.execute(
      getTestDb(),
    )
    const help = (decision: string, mode: string) =>
      sql`insert into helps (run_id, decision, mode, status, subject)
        values (${run}, ${decision}, ${mode}, 'queued', '{}'::jsonb)`.execute(getTestDb())
    await help('mockup', 'advise')
    await expect(help('mockup', 'review')).rejects.toThrow('helps_mode_of_decision')
  })

  it('refuses down while a mockup exists, and undoes itself otherwise', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const id = await project()
    await sql`insert into mockups (project_id, number, title, brief) values (${id}, 1, 'T', 'B')`.execute(
      getTestDb(),
    )
    const refused = await migrator().migrateTo('032_project_runs')
    expect(refused.error).toBeDefined()
    expect(String(refused.error)).toContain('mockups')
    await sql`delete from mockups`.execute(getTestDb())
    expect((await migrator().migrateTo('032_project_runs')).error).toBeUndefined()
    await expect(
      sql`insert into runs (task_id, project_id, kind, number, status)
        values (null, ${id}, 'mockup', 1, 'queued')`.execute(getTestDb()),
    ).rejects.toThrow()
    const tables = await sql<{
      n: string
    }>`select count(*)::text as n from information_schema.tables
      where table_name in ('mockups', 'mockup_rounds', 'mockup_variants', 'kit_suggestions')`.execute(
      getTestDb(),
    )
    expect(tables.rows[0]!.n).toBe('0')
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  it('refuses down while a mockup run exists', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const id = await project()
    await insertRun(id, runRows[0]!)
    const refused = await migrator().migrateTo('032_project_runs')
    expect(String(refused.error)).toContain('mockup')
  })
})
