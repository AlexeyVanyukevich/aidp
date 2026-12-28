import { hostname } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { migrations } from '../../src/db/migrations/index.js'

const savedMachine = process.env.MACHINE_ID
const savedHome = process.env.BOARD_HOME

beforeEach(resetDb)
afterEach(() => {
  for (const [name, value] of [
    ['MACHINE_ID', savedMachine],
    ['BOARD_HOME', savedHome],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})
afterAll(closeTestDb)

const migrator = () =>
  new Migrator({ db: getTestDb(), provider: { getMigrations: async () => migrations } })

/** P keeps its own clone at /w/p; the board keeps K's. Written to the schema before the migration. */
async function seedBefore(): Promise<{ p: string; k: string }> {
  expect((await migrator().migrateTo('034_runners')).error).toBeUndefined()
  const { rows } = await sql<{ key: string; id: string }>`
    insert into projects (key, name, repo_path, repo_kept, github_repo, base_branch)
    values ('PP', 'P', '/w/p', false, 'o/p', 'main'),
           ('KK', 'K', '/home/repos/K', true, 'o/k', 'main')
    returning key, id`.execute(getTestDb())
  const id = (key: string) => rows.find((row) => row.key === key)!.id
  return { p: id('PP'), k: id('KK') }
}

const paths = async () =>
  (
    await sql<{
      project_id: string
      machine_id: string
      repo_path: string
    }>`select project_id, machine_id, repo_path from project_paths`.execute(getTestDb())
  ).rows

describe('035 project paths', () => {
  afterEach(async () => {
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
  })

  it('AC2: copies the own clones for the machine that migrates, and drops the columns', async () => {
    const { p, k } = await seedBefore()
    process.env.MACHINE_ID = 'box-a'
    expect((await migrator().migrateToLatest()).error).toBeUndefined()

    expect(await paths()).toEqual([{ project_id: p, machine_id: 'box-a', repo_path: '/w/p' }])
    const columns = await sql<{ column_name: string }>`select column_name
      from information_schema.columns where table_name = 'projects'`.execute(getTestDb())
    expect(columns.rows.map((row) => row.column_name)).not.toContain('repo_path')
    expect(columns.rows.map((row) => row.column_name)).not.toContain('repo_kept')

    const insert = (project: string, machine: string, path: string) =>
      sql`insert into project_paths (project_id, machine_id, repo_path)
        values (${project}, ${machine}, ${path})`.execute(getTestDb())
    await expect(insert(p, 'box-a', '/w/other')).rejects.toThrow(/duplicate key/)
    await expect(insert(k, 'box-a', '/w/p')).rejects.toThrow(/duplicate key/)
    await insert(k, 'box-b', '/w/p')
    await expect(insert(k, '', '/w/q')).rejects.toThrow(/check constraint/)
  })

  it('AC2: names the host when MACHINE_ID is unset', async () => {
    const { p } = await seedBefore()
    delete process.env.MACHINE_ID
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    expect(await paths()).toEqual([{ project_id: p, machine_id: hostname(), repo_path: '/w/p' }])
  })

  it('AC3: undoes to the machine’s row, else the board’s clone, and can run again', async () => {
    const { p, k } = await seedBefore()
    process.env.MACHINE_ID = 'box-a'
    process.env.BOARD_HOME = '/boards/home'
    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    await sql`insert into project_paths (project_id, machine_id, repo_path)
      values (${p}, 'box-b', '/w/b-only')`.execute(getTestDb())

    expect((await migrator().migrateTo('034_runners')).error).toBeUndefined()
    const { rows } = await sql<{
      id: string
      repo_path: string
      repo_kept: boolean
    }>`select id, repo_path, repo_kept from projects`.execute(getTestDb())
    expect(rows.find((row) => row.id === p)).toMatchObject({ repo_path: '/w/p', repo_kept: false })
    expect(rows.find((row) => row.id === k)).toMatchObject({
      repo_path: join('/boards/home', 'repos', 'KK'),
      repo_kept: true,
    })
    const table = await sql`select to_regclass('project_paths') as t`.execute(getTestDb())
    expect(table.rows).toEqual([{ t: null }])

    expect((await migrator().migrateToLatest()).error).toBeUndefined()
    expect(await paths()).toEqual([{ project_id: p, machine_id: 'box-a', repo_path: '/w/p' }])
  })
})
