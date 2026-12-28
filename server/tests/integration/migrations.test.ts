import { hostname } from 'node:os'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, createUser, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'
import {
  APPROVAL_STATUSES,
  EVENT_TYPES,
  PHASE_STATUSES,
  RUN_STATUSES,
  TASK_STATES,
  type RunStatus,
} from '../../src/shared/vocabulary.js'

beforeEach(resetDb)
afterAll(closeTestDb)

/**
 * Raw, because `test_command` exists only in a database migrated below 007, and `repo_path` only
 * in one migrated below 035.
 */
async function project() {
  const db = getTestDb()
  const has = async (column: string) => {
    const { rows } = await sql<{
      n: number
    }>`select count(*)::int as n from information_schema.columns
      where table_name = 'projects' and column_name = ${column}`.execute(db)
    return rows[0]?.n === 1
  }
  const old = await has('test_command')
  const withPath = await has('repo_path')
  const result = await sql<{ id: string }>`
    insert into projects (key, name, github_repo, base_branch ${withPath ? sql`, repo_path` : sql``} ${old ? sql`, test_command` : sql``})
    values ('PAY', 'Payments', 'owner/pay', 'main' ${withPath ? sql`, '/tmp/pay'` : sql``} ${old ? sql`, 'npm test'` : sql``})
    returning id`.execute(db)
  const row = result.rows[0]!
  // Undone through 035 and 022, a project needs the row of the machine the migration runs on.
  if (!withPath) {
    await sql`insert into project_paths (project_id, machine_id, repo_path)
      values (${row.id}, ${process.env.MACHINE_ID?.trim() || hostname()}, '/tmp/pay')`.execute(db)
  }
  return row
}

describe('the initial migration', () => {
  it('creates every table in the spec', async () => {
    const { rows } = await sql<{ table_name: string }>`
      select table_name from information_schema.tables where table_schema = 'public'
    `.execute(getTestDb())
    expect(rows.map((row) => row.table_name)).toEqual(
      expect.arrayContaining([
        'projects',
        'tasks',
        'specs',
        'runs',
        'run_tokens',
        'phases',
        'events',
        'approval_requests',
        'artifacts',
        'prices',
      ]),
    )
  })

  // Derived from the code's own list, so the constraint and the type cannot drift apart
  // without this failing.
  it.each(TASK_STATES)('accepts the task state %s', async (state) => {
    const { id } = await project()
    await expect(
      getTestDb()
        .insertInto('tasks')
        .values({
          project_id: id,
          number: 1,
          title: 'T',
          state,
          position: 1,
          updated_at: new Date(),
        })
        .execute(),
    ).resolves.toBeDefined()
  })

  it.each(EVENT_TYPES)('accepts the event type %s', async (type) => {
    const { id } = await project()
    const task = await getTestDb()
      .insertInto('tasks')
      .values({
        project_id: id,
        number: 1,
        title: 'T',
        state: 'running',
        position: 1,
        updated_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const run = await getTestDb()
      .insertInto('runs')
      .values({
        task_id: task.id,
        kind: 'delivery',
        number: 1,
        spec_version: 1,
        status: 'running',
        current_phase: null,
        branch: null,
        worktree_path: null,
        pr_number: null,
        pr_url: null,
        failure_reason: null,
        runner_id: null,
        started_at: null,
        ended_at: null,
        last_heartbeat_at: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await expect(
      getTestDb()
        .insertInto('events')
        .values({
          id: crypto.randomUUID(),
          run_id: run.id,
          phase_id: null,
          ts: new Date(),
          type,
          agent: null,
          model: null,
          tool: null,
          target: null,
          status: null,
          duration_ms: null,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          payload: '{}',
        })
        .execute(),
    ).resolves.toBeDefined()
  })

  it.each([
    ['a lower-case key', { key: 'pay' }],
    ['a one-letter key', { key: 'P' }],
    ['a repository without an owner', { github_repo: 'pay' }],
  ])('refuses a project with %s', async (_name, change) => {
    await expect(
      getTestDb()
        .insertInto('projects')
        .values({
          key: 'PAY',
          name: 'P',
          github_repo: 'o/p',
          base_branch: 'main',
          ...change,
        })
        .execute(),
    ).rejects.toThrow(/violates check constraint/)
  })

  it('refuses a task state it does not know', async () => {
    const { id } = await project()
    await expect(
      sql`insert into tasks (project_id, number, title, state, position)
          values (${id}, 1, 'T', 'archived', 1)`.execute(getTestDb()),
    ).rejects.toThrow(/tasks_state_known/)
  })
})

/** A task and a run on it, the run in `status`. */
async function run(status: RunStatus = 'running') {
  const { id } = await project()
  const task = await getTestDb()
    .insertInto('tasks')
    .values({
      project_id: id,
      number: 1,
      title: 'T',
      state: 'running',
      position: 1,
      updated_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return getTestDb()
    .insertInto('runs')
    .values({
      task_id: task.id,
      kind: 'delivery',
      number: 1,
      spec_version: 1,
      status,
      current_phase: null,
      branch: null,
      worktree_path: null,
      pr_number: null,
      pr_url: null,
      failure_reason: null,
      runner_id: null,
      started_at: null,
      ended_at: null,
      last_heartbeat_at: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
}

describe('the pause-and-resume migration', () => {
  it.each(RUN_STATUSES)('accepts the run status %s', async (status) => {
    await expect(run(status)).resolves.toBeDefined()
  })

  it.each(PHASE_STATUSES)('accepts the phase status %s', async (status) => {
    const { id } = await run()
    await expect(
      getTestDb()
        .insertInto('phases')
        .values({
          id: crypto.randomUUID(),
          run_id: id,
          name: 'build',
          attempt: 1,
          agent: 'builder',
          model: 'sonnet',
          status,
          session_id: null,
          summary_md: null,
          reported_cost: null,
          started_at: new Date(),
          ended_at: null,
        })
        .execute(),
    ).resolves.toBeDefined()
  })

  it.each(APPROVAL_STATUSES)('accepts the approval status %s', async (status) => {
    const { id } = await run()
    await expect(
      getTestDb()
        .insertInto('approval_requests')
        .values({
          run_id: id,
          phase_id: null,
          kind: 'question',
          question: 'Which colour?',
          options: '[]',
          recommendation: null,
          context_md: null,
          status,
          answer: null,
          checkpoint: null,
          files: null,
          answered_at: null,
        })
        .execute(),
    ).resolves.toBeDefined()
  })

  it.each([
    ['pending work it does not know', sql`update runs set pending = 'other'`, /runs_pending_known/],
    ['a run status it does not know', sql`update runs set status = 'parked'`, /runs_status_known/],
  ])('refuses %s', async (_name, statement, constraint) => {
    await run()
    await expect(statement.execute(getTestDb())).rejects.toThrow(constraint)
  })

  it('goes down and up again to the same columns', async () => {
    const before = await columns()
    expect((await migrator().migrateTo('001_initial')).error).toBeUndefined()
    expect(await columns()).not.toContain('runs.checkpoint')
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    expect(await columns()).toEqual(before)
  })
})

const columns = async () =>
  (
    await sql<{ c: string }>`select table_name || '.' || column_name as c
      from information_schema.columns where table_schema = 'public' order by 1`.execute(getTestDb())
  ).rows.map((row) => row.c)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

describe('the drafted-specs migration', () => {
  it('numbers the runs already there by task and kind, in creation order', async () => {
    expect((await migrator().migrateTo('002_pause_and_resume')).error).toBeUndefined()
    const db = getTestDb()
    const { id: projectId } = await project()
    const { rows: tasks } = await sql<{ id: string }>`
      insert into tasks (project_id, number, title, state, position, updated_at)
      values (${projectId}, 1, 'A', 'running', 1, now()), (${projectId}, 2, 'B', 'running', 2, now())
      returning id`.execute(db)
    const [a, b] = tasks.map((task) => task.id)
    // Created in this order: two drafts and two runs on A, interleaved, and one run on B.
    const kinds = [
      [a, 'delivery'],
      [a, 'spec'],
      [b, 'delivery'],
      [a, 'delivery'],
      [a, 'spec'],
    ] as const
    for (const [index, [task, kind]] of kinds.entries())
      await sql`insert into runs (task_id, kind, spec_version, status, created_at)
        values (${task}, ${kind}, 1, 'succeeded', now() + make_interval(secs => ${index}))`.execute(
        db,
      )
    await sql`insert into specs (task_id, version, body_md, status)
      values (${a}, 1, '## Requirements', 'draft')`.execute(db)

    expect((await migrator().migrateToLatest()).error).toBeUndefined()

    const { rows } = await sql<{ number: number }>`
      select number from runs order by created_at`.execute(db)
    expect(rows.map((row) => row.number)).toEqual([1, 1, 1, 2, 2])
    const spec = await db.selectFrom('specs').select('run_id').executeTakeFirstOrThrow()
    expect(spec.run_id).toBeNull()
  })

  it('refuses a delivery run without a spec version, and accepts a spec run without one', async () => {
    const { id } = await run()
    const { task_id: taskId } = await getTestDb()
      .selectFrom('runs')
      .select('task_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const insert = (kind: 'spec' | 'delivery') =>
      sql`insert into runs (task_id, kind, number, spec_version, status)
        values (${taskId}, ${kind}, 2, null, 'queued')`.execute(getTestDb())
    await expect(insert('delivery')).rejects.toThrow(/runs_delivery_has_spec/)
    await expect(insert('spec')).resolves.toBeDefined()
  })

  // In SQL: the kind joins the code's vocabulary with its rules, in a later commit.
  it('keeps a batch of questions', async () => {
    const { id } = await run()
    await sql`insert into approval_requests (run_id, kind, question, options, questions, status)
      values (${id}, 'questions', '1 question about the spec', '[]',
        ${JSON.stringify([{ id: 'q1', question: 'How often?', options: [] }])}, 'open')`.execute(
      getTestDb(),
    )
    const row = await getTestDb()
      .selectFrom('approval_requests')
      .select('questions')
      .executeTakeFirstOrThrow()
    expect(row.questions).toEqual([{ id: 'q1', question: 'How often?', options: [] }])
  })

  it('goes down and up again to the same columns', async () => {
    const before = await columns()
    expect((await migrator().migrateTo('002_pause_and_resume')).error).toBeUndefined()
    expect(await columns()).not.toContain('runs.number')
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    expect(await columns()).toEqual(before)
  })
})

describe('running migrations', () => {
  it('names a failed migration and carries the database’s error', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js')
    const failing = {
      '999_broken': {
        up: async (db: never) => {
          await sql`select * from no_such_table`.execute(db)
        },
      },
    }
    await expect(runMigrations(getTestDb(), { ...migrations, ...failing })).rejects.toThrow(
      /Migration "999_broken" failed: .*no_such_table/,
    )
    const row = await sql`select 1 from kysely_migration where name = '999_broken'`.execute(
      getTestDb(),
    )
    expect(row.rows).toEqual([])
  })
})

describe('the project-test-commands migration', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  async function seedOld() {
    expect((await migrator().migrateTo('006_project_links')).error).toBeUndefined()
    const db = getTestDb()
    await sql`insert into projects (key, name, repo_path, github_repo, base_branch, test_command)
      values ('PAY', 'P', '/tmp/p', 'o/p', 'main', 'npm run pay'),
             ('ZLC', 'Z', '/tmp/z', 'o/z', 'main', 'make check')`.execute(db)
    const { rows } = await sql<{ id: string }>`
      insert into tasks (project_id, number, title, state, position, updated_at)
      select id, 1, 'A', 'running', 1, now() from projects where key = 'PAY' returning id`.execute(
      db,
    )
    const taskId = rows[0]!.id
    await sql`insert into specs (task_id, version, body_md, status) values (${taskId}, 1, 'x', 'approved')`.execute(
      db,
    )
    await sql`insert into runs (task_id, kind, number, spec_version, status, started_at)
      values (${taskId}, 'delivery', 1, 1, 'failed', now())`.execute(db)
    await sql`insert into runs (task_id, kind, number, spec_version, status)
      values (${taskId}, 'delivery', 2, 1, 'queued')`.execute(db)
  }

  it('moves each test command into a default row, fixes started runs, and reverses', async () => {
    await seedOld()
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const db = getTestDb()
    const commands = await sql<{ key: string; name: string; command: string; is_default: boolean }>`
      select p.key, c.name, c.command, c.is_default from project_test_commands c
      join projects p on p.id = c.project_id order by p.key`.execute(db)
    expect(commands.rows).toEqual([
      { key: 'PAY', name: 'tests', command: 'npm run pay', is_default: true },
      { key: 'ZLC', name: 'tests', command: 'make check', is_default: true },
    ])
    expect(await columns()).not.toContain('projects.test_command')
    const runs = await sql<{ number: number; test_command: string | null }>`
      select number, test_command from runs order by number`.execute(db)
    expect(runs.rows).toEqual([
      { number: 1, test_command: 'npm run pay' },
      { number: 2, test_command: null },
    ])

    expect((await migrator().migrateTo('006_project_links')).error).toBeUndefined()
    const back = await sql<{ key: string; test_command: string }>`
      select key, test_command from projects order by key`.execute(db)
    expect(back.rows).toEqual([
      { key: 'PAY', test_command: 'npm run pay' },
      { key: 'ZLC', test_command: 'make check' },
    ])
  })

  it.each([
    ['a second default', 'other', 'true'],
    ['a name differing only in case', 'TESTS', 'false'],
  ])('refuses %s for a project', async (_name, name, isDefault) => {
    const { id } = await project()
    const db = getTestDb()
    await sql`insert into project_test_commands (project_id, name, command, is_default)
      values (${id}, 'tests', 'npm test', true)`.execute(db)
    await expect(
      sql`insert into project_test_commands (project_id, name, command, is_default)
        values (${id}, ${name}, 'x', ${isDefault === 'true'})`.execute(db),
    ).rejects.toThrow(/project_test_commands_(default|name)/)
  })
})

describe('the title-runs migration', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  async function insertTitleRows() {
    const { id: projectId } = await project()
    const db = getTestDb()
    const { rows } = await sql<{ id: string }>`
      insert into tasks (project_id, number, title, state, position, updated_at)
      values (${projectId}, 1, 'A', 'backlog', 1, now()) returning id`.execute(db)
    const taskId = rows[0]!.id
    const made = await sql<{ id: string }>`
      insert into runs (task_id, kind, number, status, current_phase)
      values (${taskId}, 'title', 1, 'running', 'title') returning id`.execute(db)
    const runId = made.rows[0]!.id
    await sql`insert into phases (id, run_id, name, attempt, agent, model, status, started_at)
      values (gen_random_uuid(), ${runId}, 'title', 1, 'title-writer', 'sonnet', 'running', now())`.execute(
      db,
    )
    await sql`insert into artifacts (run_id, kind, body_md)
      values (${runId}, 'title', '')`.execute(db)
    return taskId
  }

  it('accepts a title run, phase and artifact, and removes them on the way down', async () => {
    const taskId = await insertTitleRows()
    const db = getTestDb()
    expect((await migrator().migrateTo('007_project_test_commands')).error).toBeUndefined()
    for (const table of ['runs', 'phases', 'artifacts']) {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from ${sql.table(table)}`.execute(db)
      expect(rows[0]!.n).toBe(0)
    }
    // The earlier checks stand again.
    await expect(
      sql`insert into runs (task_id, kind, number, status) values (${taskId}, 'title', 1, 'queued')`.execute(
        db,
      ),
    ).rejects.toThrow(/runs_kind_known/)
    await expect(
      sql`insert into runs (task_id, kind, number, status, spec_version)
        values (${taskId}, 'spec', 1, 'running', null)`.execute(db),
    ).resolves.toBeDefined()
    await expect(
      sql`update runs set current_phase = 'title' where task_id = ${taskId}`.execute(db),
    ).rejects.toThrow(/runs_phase_known/)
  })
})

describe('the helps migration', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  it('allows a help phase, and its down step deletes Help phases, their events and tokens', async () => {
    const db = getTestDb()
    const { id } = await project()
    const task = await db
      .insertInto('tasks')
      .values({
        project_id: id,
        number: 1,
        title: 'T',
        state: 'running',
        position: 1,
        updated_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const run = await sql<{ id: string }>`
      insert into runs (task_id, kind, number, spec_version, status)
      values (${task.id}, 'delivery', 1, 1, 'paused') returning id`.execute(db)
    const runId = run.rows[0]!.id
    const phase = (name: 'build' | 'help') => ({
      id: crypto.randomUUID(),
      run_id: runId,
      name,
      attempt: 1,
      agent: 'a',
      model: 'opus',
      status: 'succeeded' as const,
      session_id: null,
      summary_md: null,
      reported_cost: null,
      started_at: new Date(),
      ended_at: null,
    })
    const build = phase('build')
    const help = phase('help')
    await db.insertInto('phases').values([build, help]).execute()
    for (const phaseId of [build.id, help.id])
      await sql`insert into events (id, run_id, phase_id, ts, type)
        values (${crypto.randomUUID()}, ${runId}, ${phaseId}, now(), 'message')`.execute(db)

    expect((await migrator().migrateTo('008_title_runs')).error).toBeUndefined()
    const phases = await sql<{ name: string }>`select name from phases`.execute(db)
    expect(phases.rows).toEqual([{ name: 'build' }])
    const events = await sql<{ phase_id: string }>`select phase_id from events`.execute(db)
    expect(events.rows).toEqual([{ phase_id: build.id }])
    expect(await columns()).not.toContain('run_tokens.help_id')
    expect(await columns()).not.toContain('helps.id')
    await expect(db.insertInto('phases').values(phase('help')).execute()).rejects.toThrow(
      /phases_name_known/,
    )
  })
})

describe('migration 013', () => {
  const migrator013 = () =>
    new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

  // These tests stop at 013; every later test file needs the database at the latest migration.
  afterEach(async () => {
    expect((await migrator013().migrateToLatest()).error).toBeUndefined()
  })

  /** The three `helps` checks as text, with the quoted words of each. */
  async function helpChecks(): Promise<Record<string, string[]>> {
    const { rows } = await sql<{ conname: string; def: string }>`
      select conname, pg_get_constraintdef(oid) as def from pg_constraint
      where contype = 'c' and conrelid = 'helps'::regclass
        and conname in ('helps_mode_known', 'helps_decision_known', 'helps_mode_of_decision')`.execute(
      getTestDb(),
    )
    return Object.fromEntries(
      rows.map((row) => [row.conname, [...row.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!)]),
    )
  }

  async function runId(): Promise<string> {
    const db = getTestDb()
    const { id: projectId } = await project()
    const task = await sql<{ id: string }>`
      insert into tasks (project_id, number, title, state, position, updated_at)
      values (${projectId}, 1, 'A', 'review', 1, now()) returning id`.execute(db)
    const run = await sql<{ id: string }>`
      insert into runs (task_id, kind, number, status, queued_at)
      values (${task.rows[0]!.id}, 'help', 1, 'queued', null) returning id`.execute(db)
    return run.rows[0]!.id
  }

  const insertHelp = (run: string, mode: string) =>
    sql`insert into helps (run_id, decision, mode, status, subject)
      values (${run}, 'pull_request', ${mode}, 'queued', '{"pr_run_id":"x"}')`.execute(getTestDb())

  const lists = {
    before: {
      helps_mode_known: ['suggest', 'explain', 'review', 'restate', 'recommend', 'check', 'advise'],
      helps_decision_known: ['question', 'spec_review', 'stopped_run', 'mark_done', 'proposal'],
    },
    added: { helps_mode_known: 'code_review', helps_decision_known: 'pull_request' },
  }

  it('adds this slice’s values to 012’s lists and nothing else, and down restores them', async () => {
    expect((await migrator013().migrateTo('012_proposals')).error).toBeUndefined()
    const at012 = await helpChecks()
    expect((await migrator013().migrateTo('013_pull_request_review')).error).toBeUndefined()
    const at013 = await helpChecks()
    expect(at013.helps_mode_known).toEqual([...lists.before.helps_mode_known, 'code_review'])
    expect(at013.helps_decision_known).toEqual([
      ...lists.before.helps_decision_known,
      'pull_request',
    ])
    expect(at013.helps_mode_of_decision).toEqual([
      ...at012.helps_mode_of_decision!,
      'pull_request',
      'code_review',
    ])
    expect((await migrator013().migrateTo('012_proposals')).error).toBeUndefined()
    expect(await helpChecks()).toEqual(at012)
    expect((await migrator013().migrateTo('013_pull_request_review')).error).toBeUndefined()
  })

  it('accepts a code review and refuses another mode for the decision', async () => {
    expect((await migrator013().migrateTo('013_pull_request_review')).error).toBeUndefined()
    const run = await runId()
    await insertHelp(run, 'code_review')
    await expect(insertHelp(run, 'review')).rejects.toThrow(/helps_mode_of_decision/)
  })

  it('refuses to roll back while a review exists, and changes nothing', async () => {
    expect((await migrator013().migrateTo('013_pull_request_review')).error).toBeUndefined()
    await insertHelp(await runId(), 'code_review')
    const before = await helpChecks()
    const result = await migrator013().migrateTo('012_proposals')
    expect(String(result.error)).toContain(
      'Cannot roll back 013: pull-request reviews exist, and removing them would lose their phases, events and cost.',
    )
    expect(await helpChecks()).toEqual(before)
  })
})

describe('migration 027', () => {
  const migrator027 = () =>
    new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

  afterEach(async () => {
    expect((await migrator027().migrateToLatest()).error).toBeUndefined()
  })

  it('backfills five-minute prices at 1.25 times the input and leaves events at zero', async () => {
    expect((await migrator027().migrateTo('026_run_failures')).error).toBeUndefined()
    const { id: runId } = await run()
    await sql`insert into prices (model, effective_from, input, output, cache_read, cache_write)
      values ('m', '2026-01-01', 5, 25, 0.5, 10)`.execute(getTestDb())
    await sql`insert into events (id, run_id, ts, type, cache_write)
      values (${crypto.randomUUID()}, ${runId}, now(), 'message', 40)`.execute(getTestDb())
    expect((await migrator027().migrateToLatest()).error).toBeUndefined()
    const price = await sql<{ cache_write_5m: string }>`select cache_write_5m from prices`.execute(
      getTestDb(),
    )
    expect(Number(price.rows[0]?.cache_write_5m)).toBe(6.25)
    const event = await sql<{ cache_write_5m: string }>`select cache_write_5m from events`.execute(
      getTestDb(),
    )
    expect(Number(event.rows[0]?.cache_write_5m)).toBe(0)
    const nullable = await sql<{ table_name: string; is_nullable: string }>`
      select table_name, is_nullable from information_schema.columns
      where column_name = 'cache_write_5m' order by table_name`.execute(getTestDb())
    expect(nullable.rows).toEqual([
      { table_name: 'events', is_nullable: 'NO' },
      { table_name: 'prices', is_nullable: 'NO' },
    ])
  })
})

describe('migration 029', () => {
  const migrator029 = () =>
    new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

  afterEach(async () => {
    expect((await migrator029().migrateToLatest()).error).toBeUndefined()
  })

  it('keeps one final result for each project and pull request number (AC3)', async () => {
    expect((await migrator029().migrateTo('028_invitations')).error).toBeUndefined()
    const { id } = await project()
    expect((await migrator029().migrateToLatest()).error).toBeUndefined()
    const insert = (number: number, result: string) =>
      sql`insert into pull_results (project_id, pr_number, result, at)
        values (${id}, ${number}, ${result}, now())`.execute(getTestDb())

    await insert(1, 'merged')
    await insert(2, 'closed')
    await expect(insert(1, 'closed')).rejects.toThrow(/duplicate key/)
    await expect(insert(3, 'open')).rejects.toThrow(/check constraint/)
  })
})

describe('030 user_identities (AC11)', () => {
  const link = (userId: string, subject: string) =>
    sql`insert into user_identities (user_id, provider, subject, email)
      values (${userId}, 'github', ${subject}, 'a@x.io')`.execute(getTestDb())

  it('refuses a second row for one provider and subject, and goes with its user', async () => {
    const user = await createUser('a@x.io')
    await link(user.id, '42')
    await expect(link(user.id, '42')).rejects.toThrow(/user_identities_provider_subject_key/)
    await sql`delete from users where id = ${user.id}`.execute(getTestDb())
    const rows = await sql`select 1 from user_identities`.execute(getTestDb())
    expect(rows.rows).toHaveLength(0)
  })

  it('drops the table on down', async () => {
    const db = getTestDb()
    const migrator = new Migrator({ db, provider: { getMigrations: async () => migrations } })
    try {
      expect((await migrator.migrateTo('029_pull_results')).error).toBeUndefined()
      await expect(sql`select 1 from user_identities`.execute(db)).rejects.toThrow()
    } finally {
      expect((await migrator.migrateToLatest()).error).toBeUndefined()
    }
  })
})
