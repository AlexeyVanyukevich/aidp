import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

describe('migration 021', () => {
  it('makes the built-in user owner and author of what exists (AC2)', async () => {
    const db = getTestDb()
    expect((await migrator().migrateTo('020_platforms')).error).toBeUndefined()
    const project = await sql<{ id: string }>`
      insert into projects (key, name, repo_path, github_repo, base_branch)
      values ('PAY', 'Payments', '/tmp/pay', 'owner/pay', 'main') returning id`.execute(db)
    const projectId = project.rows[0]!.id
    const task = await sql<{ id: string }>`
      insert into tasks (project_id, number, title, state, position, updated_at)
      values (${projectId}, 1, 'A', 'running', 1, now()) returning id`.execute(db)
    await sql`insert into runs (task_id, kind, number, status, spec_version)
      values (${task.rows[0]!.id}, 'delivery', 1, 'running', 1)`.execute(db)

    expect((await migrator().migrateToLatest()).error).toBeUndefined()

    const users = await sql<{ id: string; is_builtin: boolean; email: string | null }>`
      select id, is_builtin, email from users`.execute(db)
    expect(users.rows).toHaveLength(1)
    const builtin = users.rows[0]!
    expect(builtin.is_builtin).toBe(true)
    expect(builtin.email).toBeNull()
    const members = await sql`select user_id, role, project_id from project_members`.execute(db)
    expect(members.rows).toEqual([{ user_id: builtin.id, role: 'owner', project_id: projectId }])
    const tasks = await sql`select created_by from tasks`.execute(db)
    expect(tasks.rows).toEqual([{ created_by: builtin.id }])
    const runs = await sql`select started_by from runs`.execute(db)
    expect(runs.rows).toEqual([{ started_by: builtin.id }])
  })

  it('refuses a second built-in user and a duplicate email ignoring case', async () => {
    const db = getTestDb()
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    await expect(sql`insert into users (is_builtin) values (true)`.execute(db)).rejects.toThrow()
    await sql`insert into users (email, password_hash) values ('A@x.io', 'h')`.execute(db)
    await expect(
      sql`insert into users (email, password_hash) values ('a@X.io', 'h')`.execute(db),
    ).rejects.toThrow()
  })
})
