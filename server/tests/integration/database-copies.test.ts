import { isAbsolute, relative } from 'node:path'
import { afterAll, describe, expect, inject, it } from 'vitest'
import { sql } from 'kysely'
import pg from 'pg'
import { migrations } from '../../src/db/migrations/index.js'
import { copyName } from '../copy-names.js'
import { createCopy, dropCopy, sweepCopies } from '../database-copies.js'
import { testDatabaseServer, withDatabase } from '../test-database.js'
import { closeTestDb, getTestDb, testConfig } from './helpers.js'

afterAll(closeTestDb)

const current = async () => {
  const { rows } = await sql<{ name: string }>`select current_database() as name`.execute(
    getTestDb(),
  )
  return rows[0]!.name
}

describe('a test file’s database', () => {
  it('is a copy of the migrated template, named for the file', async () => {
    const name = await current()
    expect(name).toBe(copyName(inject('templateName'), expect.getState().testPath!))
    expect(name).not.toBe(inject('templateName'))
    expect(new URL(testConfig().databaseUrl).pathname).toBe(`/${name}`)
    const { rows } = await sql<{ name: string }>`select name from kysely_migration
      order by name`.execute(getTestDb())
    expect(rows.map((row) => row.name)).toEqual(Object.keys(migrations).sort())
  })

  it('cannot be reached through the template, which refuses connections', async () => {
    const url = withDatabase(inject('maintenanceUrl'), inject('templateName'))
    const client = new pg.Client({ connectionString: url })
    try {
      await expect(client.connect()).rejects.toThrow(/not currently accepting connections/)
    } finally {
      await client.end()
    }
  })

  it('leaves the board’s home inside the file’s BOARD_HOME', () => {
    const inside = relative(process.env.BOARD_HOME!, testConfig().home)
    expect(inside).not.toBe('')
    expect(inside.startsWith('..') || isAbsolute(inside)).toBe(false)
  })
})

describe('the sweep of the global teardown', () => {
  let made: string[] = []

  afterAll(async () => {
    for (const name of made) await dropCopy(inject('maintenanceUrl'), name)
  })

  it('drops every database under the prefix and no other', async () => {
    const own = await current()
    const prefix = `${own}_sweep_`
    const under = [`${prefix}a`, `${prefix}b`]
    const outside = `${own}_other`
    made = [...under, outside]
    for (const name of made)
      await createCopy(inject('maintenanceUrl'), name, inject('templateName'))

    await sweepCopies(inject('maintenanceUrl'), prefix)

    const { rows } = await sql<{ datname: string }>`select datname from pg_database
      where datname in (${sql.join(made)})`.execute(getTestDb())
    expect(rows.map((row) => row.datname)).toEqual([outside])
  })
})

// A named server's settings are its own: the helper changes only the container it starts.
describe('the container’s durability settings', () => {
  it
    .skipIf(testDatabaseServer(process.env) !== undefined)
    .each(['fsync', 'synchronous_commit', 'full_page_writes'])('has %s off', async (setting) => {
    const { rows } = await sql<Record<string, string>>`show ${sql.raw(setting)}`.execute(
      getTestDb(),
    )
    expect(rows[0]![setting]).toBe('off')
  })
})
