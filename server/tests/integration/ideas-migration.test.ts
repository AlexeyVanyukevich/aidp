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

async function project(): Promise<{ projectId: string; taskId: string }> {
  const db = getTestDb()
  const p = await sql<{ id: string }>`
    with p as (
      insert into projects (key, name, github_repo, base_branch)
      values ('ASK', 'Ask', 'owner/ask', 'main') returning id),
    r as (
      insert into project_paths (project_id, machine_id, repo_path)
      select id, ${migrationMachine()}, '/tmp/ask' from p)
    select id from p`.execute(db)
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
  /** The constraint that refuses the row; null when it inserts. */
  refusedBy: string | null
}

const runBase = { task: false, project: true, kind: 'ideas', note: null, status: 'queued' }
const runRows: RunRow[] = [
  { name: 'an ideas run with only a project', ...runBase, refusedBy: null },
  {
    name: 'an ideas run with a note of 1,000 characters',
    ...runBase,
    note: 'x'.repeat(1000),
    refusedBy: null,
  },
  {
    name: 'a run with neither a task nor a project',
    ...runBase,
    kind: 'delivery',
    project: false,
    refusedBy: 'runs_task_xor_project',
  },
  {
    name: 'a run with both a task and a project',
    ...runBase,
    task: true,
    refusedBy: 'runs_task_xor_project',
  },
  {
    name: 'an ideas run with a note of 1,001 characters',
    ...runBase,
    note: 'x'.repeat(1001),
    refusedBy: 'runs_ideas_note_only_ideas',
  },
  {
    name: 'a delivery run with an ideas note',
    ...runBase,
    kind: 'delivery',
    task: true,
    project: false,
    note: 'n',
    refusedBy: 'runs_ideas_note_only_ideas',
  },
  {
    name: 'an ideas run with a task and no project',
    ...runBase,
    task: true,
    project: false,
    refusedBy: 'runs_project_kinds',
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
    if (row.refusedBy === null) await insertRun(ids, row)
    else await expect(insertRun(ids, row)).rejects.toThrow(row.refusedBy)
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

  // Every refused row satisfies 012's checks wherever it can, so that only 023's refuses it.
  const proposalRows = [
    { name: 'an unrelated proposal with no task', related: false, workaround: null, ok: true },
    { name: 'a related proposal with no task', related: true, workaround: null, ok: false },
    {
      name: 'a related proposal with no task and a workaround',
      related: true,
      workaround: 'w',
      ok: false,
    },
    { name: 'a workaround on a proposal with no task', related: false, workaround: 'w', ok: false },
  ]
  it.each(proposalRows)('proposal: $name', async (row) => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!)
    const { rows } = await sql<{ id: string }>`select id from runs`.execute(getTestDb())
    const run = rows[0]!.id
    let approval: string | null = null
    if (row.related) {
      const made = await sql<{ id: string }>`
        insert into approval_requests (run_id, kind, question, status)
        values (${run}, 'question', 'q', 'open') returning id`.execute(getTestDb())
      approval = made.rows[0]!.id
    }
    const insert = sql`insert into proposals (run_id, phase_id, task_id, project_id, number, title,
        description_md, related, bearing_md, workaround_md, approval_id)
      values (${run}, null, null, ${ids.projectId}, 1, 'T', 'D', ${row.related},
        ${row.related ? 'b' : null}, ${row.workaround}, ${approval})`.execute(getTestDb())
    if (row.ok) await insert
    else await expect(insert).rejects.toThrow('proposals_taskless_unrelated')
  })

  it('allows one ideas run in flight per project, and another after it ended', async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const ids = await project()
    await insertRun(ids, runRows[0]!, 1)
    await expect(insertRun(ids, runRows[0]!, 2)).rejects.toThrow('runs_ideas_in_flight')
    await sql`update runs set status = 'running'`.execute(getTestDb())
    await expect(insertRun(ids, runRows[0]!, 2)).rejects.toThrow('runs_ideas_in_flight')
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
    ).rejects.toThrow('runs_kind_known')
    // A real run, so that only the name is left for the database to refuse.
    const made = await sql<{ id: string }>`
      insert into runs (task_id, kind, number, status, spec_version)
        values (${ids.taskId}, 'delivery', 1, 'queued', 1) returning id`.execute(getTestDb())
    const run = made.rows[0]!.id
    await expect(
      sql`update runs set current_phase = 'ideas' where id = ${run}`.execute(getTestDb()),
    ).rejects.toThrow('runs_phase_known')
    const phase = (name: string) =>
      sql`insert into phases (id, run_id, name, attempt, agent, model, status, started_at)
        values (gen_random_uuid(), ${run}, ${name}, 1, 'a', 'm', 'running', now())`.execute(
        getTestDb(),
      )
    await expect(phase('ideas')).rejects.toThrow('phases_name_known')
    await phase('build')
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
