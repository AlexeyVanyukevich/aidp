import { hostname } from 'node:os'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../src/db/schema.js'
import type { TaskState } from '../../src/shared/vocabulary.js'

/** The machine every test app answers for, unless a test sets its own. */
export const TEST_MACHINE_ID = 'test-machine'

/** The machine a migration run by a test names its rows for: `MACHINE_ID`, else the host. */
export const migrationMachine = (): string => process.env.MACHINE_ID?.trim() || hostname()

/**
 * A raw project on whatever schema the database is at, for a migration test that seeds before
 * and after a migration: the path goes in `projects.repo_path` below 035, and in `project_paths`
 * for the machine the migration runs on from it.
 */
export async function insertRawProject(
  db: Kysely<Database>,
  project: { key: string; githubRepo: string; path: string },
): Promise<string> {
  const { rows: columns } = await sql<{ n: number }>`select count(*)::int as n
    from information_schema.columns where table_name = 'projects' and column_name = 'repo_path'`.execute(
    db,
  )
  if (columns[0]?.n === 1) {
    const { rows } = await sql<{ id: string }>`
      insert into projects (key, name, repo_path, github_repo, base_branch)
      values (${project.key}, ${project.key}, ${project.path}, ${project.githubRepo}, 'main')
      returning id`.execute(db)
    return rows[0]!.id
  }
  const { rows } = await sql<{ id: string }>`
    with p as (
      insert into projects (key, name, github_repo, base_branch)
      values (${project.key}, ${project.key}, ${project.githubRepo}, 'main') returning id),
    r as (
      insert into project_paths (project_id, machine_id, repo_path)
      select id, ${migrationMachine()}, ${project.path} from p)
    select id from p`.execute(db)
  return rows[0]!.id
}

/** Sets this machine's path for a project, or removes the row with null: the clone is then the board's. */
export async function setProjectPath(
  db: Kysely<Database>,
  projectId: string,
  repoPath: string | null,
  machineId: string = TEST_MACHINE_ID,
): Promise<void> {
  if (repoPath === null) {
    await db
      .deleteFrom('project_paths')
      .where('project_id', '=', projectId)
      .where('machine_id', '=', machineId)
      .execute()
    return
  }
  await db
    .insertInto('project_paths')
    .values({ project_id: projectId, machine_id: machineId, repo_path: repoPath })
    .onConflict((oc) =>
      oc.columns(['project_id', 'machine_id']).doUpdateSet({ repo_path: repoPath }),
    )
    .execute()
}

/** The smallest spec that lints clean: one requirement, one criterion, no open question. */
export const GOOD_SPEC = `## Requirements
1. R1 – Retries back off
## Acceptance criteria
- AC1 (R1): Given a failure Then it retries after 1s
## Open questions
`

export async function seedProject(
  db: Kysely<Database>,
  overrides: Partial<{
    key: string
    repo_path: string
    github_repo: string
    test_command: string
  }> = {},
): Promise<{ id: string; key: string }> {
  const { test_command, repo_path, ...columns } = overrides
  const project = await db
    .insertInto('projects')
    .values({
      key: 'PAY',
      name: 'Payments',
      github_repo: 'owner/pay',
      base_branch: 'main',
      ...columns,
    })
    .returning(['id', 'key'])
    .executeTakeFirstOrThrow()
  await db
    .insertInto('project_paths')
    .values({
      project_id: project.id,
      machine_id: TEST_MACHINE_ID,
      repo_path: repo_path ?? `/repos/${project.key}`,
    })
    .execute()
  await db
    .insertInto('project_test_commands')
    .values({
      project_id: project.id,
      name: 'tests',
      command: test_command ?? 'npm test',
      is_default: true,
    })
    .execute()
  return project
}

export async function seedTask(
  db: Kysely<Database>,
  projectId: string,
  overrides: Partial<{ title: string; state: TaskState; number: number; position: number }> = {},
): Promise<{ id: string }> {
  const number = overrides.number ?? 1
  await db
    .updateTable('projects')
    .set((eb) => ({
      next_task_number: eb.fn('greatest', [eb.ref('next_task_number'), eb.val(number + 1)]),
    }))
    .where('id', '=', projectId)
    .execute()
  return db
    .insertInto('tasks')
    .values({
      project_id: projectId,
      number,
      title: overrides.title ?? 'Retry webhooks',
      state: overrides.state ?? 'backlog',
      position: overrides.position ?? 1,
      updated_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
}

/** A project, a task in Ready with an approved spec, and its queued delivery run. */
export async function seedQueuedRun(
  db: Kysely<Database>,
  overrides: Partial<{
    state: TaskState
    projectKey: string
    /** Adds the task to this project instead of creating one. */
    projectId: string
    number: number
  }> = {},
): Promise<{ projectId: string; taskId: string; runId: string }> {
  const project =
    overrides.projectId === undefined
      ? await seedProject(db, { key: overrides.projectKey ?? 'PAY' })
      : { id: overrides.projectId }
  const task = await seedTask(db, project.id, {
    state: overrides.state ?? 'ready',
    number: overrides.number ?? 1,
  })
  await db
    .insertInto('specs')
    .values({
      task_id: task.id,
      version: 1,
      body_md: GOOD_SPEC,
      status: 'approved',
      approved_at: new Date(),
      criteria: JSON.stringify([
        { id: 'AC1', requirements: ['R1'], text: 'Given a failure Then it retries after 1s' },
      ]),
    })
    .execute()
  const run = await db
    .insertInto('runs')
    .values({
      task_id: task.id,
      kind: 'delivery',
      number: 1,
      spec_version: 1,
      status: 'queued',
      queued_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { projectId: project.id, taskId: task.id, runId: run.id }
}

/** A task in Running whose run is running a Build phase, as a runner leaves it mid-phase. */
export async function seedRunningRun(
  db: Kysely<Database>,
  overrides: Partial<{ projectKey: string; projectId: string; number: number }> = {},
): Promise<{
  projectId: string
  taskId: string
  runId: string
  phaseId: string
  sessionId: string
}> {
  const seeded = await seedQueuedRun(db, { state: 'running', ...overrides })
  const now = new Date()
  await db
    .updateTable('runs')
    .set({
      status: 'running',
      runner_id: 'r1',
      started_at: now,
      last_heartbeat_at: now,
      current_phase: 'build',
      queued_at: null,
    })
    .where('id', '=', seeded.runId)
    .execute()
  const phaseId = crypto.randomUUID()
  const sessionId = crypto.randomUUID()
  await db
    .insertInto('phases')
    .values({
      id: phaseId,
      run_id: seeded.runId,
      name: 'build',
      attempt: 1,
      agent: 'builder',
      model: 'sonnet',
      status: 'running',
      session_id: sessionId,
      summary_md: null,
      reported_cost: null,
      started_at: now,
      ended_at: null,
    })
    .execute()
  return { ...seeded, phaseId, sessionId }
}

/** A title run of the task, in the status given, with the suggestion it stored if any. */
export async function seedTitleRun(
  db: Kysely<Database>,
  taskId: string,
  options: {
    status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
    suggestion?: { title: string; reason: string; decision?: string | null }
    failure_reason?: string
  } = {},
): Promise<string> {
  const { count } = await db
    .selectFrom('runs')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('task_id', '=', taskId)
    .where('kind', '=', 'title')
    .executeTakeFirstOrThrow()
  const status = options.status ?? 'queued'
  const run = await db
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind: 'title',
      number: Number(count) + 1,
      status,
      queued_at: status === 'queued' ? new Date() : null,
      failure_reason: options.failure_reason ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (options.suggestion !== undefined)
    await db
      .insertInto('artifacts')
      .values({
        run_id: run.id,
        kind: 'title',
        body_md: '',
        data: JSON.stringify({ decision: null, ...options.suggestion }),
      })
      .execute()
  return run.id
}
