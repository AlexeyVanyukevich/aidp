import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import { migrations } from '../../src/db/migrations/index.js'

/** The statements a migration runs, compiled and sent nowhere. */
async function statements(run: (db: Kysely<unknown>) => Promise<void>): Promise<string[]> {
  const sent: string[] = []
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (own) => new PostgresIntrospector(own),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      sent.push(event.query.sql)
    },
  })
  await run(db)
  return sent
}

describe('the GitHub token migration', () => {
  const names = Object.keys(migrations)
  const numberOf = (name: string) => Number(name.split('_')[0])

  it('is listed last, one number above the Start migration, alone on that number', () => {
    const last = names.at(-1) ?? ''
    expect(last).toBe('025_github_token')
    expect(numberOf(last)).toBe(numberOf('024_start') + 1)
    expect(names.filter((name) => numberOf(name) === numberOf(last))).toEqual([last])
  })

  it('adds one nullable column to projects', async () => {
    const migration = migrations['025_github_token']
    expect(await statements((db) => migration!.up(db))).toEqual([
      'alter table projects add column github_token_enc text',
    ])
  })
})
