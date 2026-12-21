import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

async function task(): Promise<void> {
  const db = getTestDb()
  const project = await sql<{ id: string }>`
    insert into projects (key, name, repo_path, github_repo, base_branch)
    values ('NEW', 'New', '/tmp/new', 'owner/new', 'main') returning id`.execute(db)
  await sql`insert into tasks (project_id, number, title, state, position, updated_at)
    values (${project.rows[0]!.id}, 1, 'A', 'backlog', 1, now())`.execute(db)
}

const columns = async (): Promise<string[]> => {
  const { rows } = await sql<{ column_name: string }>`
    select column_name from information_schema.columns
    where table_name = 'tasks' and column_name in ('start', 'start_settings', 'start_result')
    order by column_name`.execute(getTestDb())
  return rows.map((row) => row.column_name)
}

describe('migration 024', () => {
  it('gives an existing task no start, and removes the columns on down (AC1)', async () => {
    expect((await migrator().migrateTo('023_ideas')).error).toBeUndefined()
    await task()

    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    const started = () =>
      sql`select start, start_settings, start_result from tasks`.execute(getTestDb())
    expect((await started()).rows).toEqual([
      { start: false, start_settings: null, start_result: null },
    ])

    expect((await migrator().migrateTo('023_ideas')).error).toBeUndefined()
    expect(await columns()).toEqual([])

    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    expect(await columns()).toEqual(['start', 'start_result', 'start_settings'])
    expect((await started()).rows).toEqual([
      { start: false, start_settings: null, start_result: null },
    ])
  })
})
