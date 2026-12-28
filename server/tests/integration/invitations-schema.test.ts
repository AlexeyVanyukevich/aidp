import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { closeTestDb, createUser, getTestDb, resetDb } from './helpers.js'
import { migrationMachine } from './fixtures.js'
import { migrations } from '../../src/db/migrations/index.js'

beforeEach(resetDb)
afterAll(closeTestDb)

async function seed() {
  const db = getTestDb()
  const user = await createUser('owner@example.com')
  const project = await sql<{ id: string }>`
    with p as (
      insert into projects (key, name, github_repo, base_branch)
      values ('INV', 'Invites', 'owner/inv', 'main') returning id),
    r as (
      insert into project_paths (project_id, machine_id, repo_path)
      select id, ${migrationMachine()}, '/tmp/inv' from p)
    select id from p`.execute(db)
  return { db, userId: user.id, projectId: project.rows[0]!.id }
}

const insert = (
  db: ReturnType<typeof getTestDb>,
  projectId: string,
  userId: string,
  email: string,
  hash: string,
) =>
  sql`insert into invitations (project_id, email, token_hash, invited_by, expires_at)
    values (${projectId}, ${email}, ${hash}, ${userId}, now() + interval '7 days')`.execute(db)

describe('invitations table', () => {
  it('refuses a second invitation for the same project and email in another case', async () => {
    const { db, userId, projectId } = await seed()
    await insert(db, projectId, userId, 'New@Example.com', 'h1')
    await expect(insert(db, projectId, userId, 'new@example.com', 'h2')).rejects.toThrow()
  })

  it('refuses a token hash already used', async () => {
    const { db, userId, projectId } = await seed()
    await insert(db, projectId, userId, 'a@example.com', 'same')
    await expect(insert(db, projectId, userId, 'b@example.com', 'same')).rejects.toThrow()
  })

  it('deletes the invitations with their project', async () => {
    const { db, userId, projectId } = await seed()
    await insert(db, projectId, userId, 'a@example.com', 'h1')
    await sql`delete from projects where id = ${projectId}`.execute(db)
    const rows = await sql`select 1 from invitations`.execute(db)
    expect(rows.rows).toHaveLength(0)
  })

  it('drops the table on down', async () => {
    const db = getTestDb()
    const migrator = new Migrator({
      db,
      provider: { getMigrations: async () => migrations },
    })
    await sql`select 1 from invitations`.execute(db)
    try {
      expect((await migrator.migrateTo('027_cache_write_5m')).error).toBeUndefined()
      await expect(sql`select 1 from invitations`.execute(db)).rejects.toThrow()
    } finally {
      expect((await migrator.migrateToLatest()).error).toBeUndefined()
    }
  })
})
