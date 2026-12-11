import { createDb } from '../../server/src/db/client.js'
import { runMigrations } from '../../server/src/db/migrate.js'
import {
  startTestDatabase,
  testDatabaseServer,
  withDatabase,
  type TestDatabase,
} from '../../server/tests/test-database.js'

declare module 'vitest' {
  export interface ProvidedContext {
    /** A connection to the maintenance database, where each file creates its database. */
    scenarioMaintenanceUrl: string
    /** The migrated database every scenario file copies its own database from. */
    scenarioTemplate: string
  }
}

interface GlobalSetupContext {
  provide: <K extends keyof import('vitest').ProvidedContext>(key: K, value: string) => void
}

let database: TestDatabase | undefined

/**
 * One database, migrated once, that every scenario file copies. It comes from the suites' helper:
 * a `postgres:16-alpine` container, whose `postgres` database is the maintenance one, or, with
 * `TEST_DATABASE_URL` set, a fresh `aidp_test_…` database on that server, the URL's own database
 * then being the maintenance one. The template's name is unique on a shared server, and so is
 * every copy's, which takes its name from the template's.
 */
export async function setup({ provide }: GlobalSetupContext): Promise<void> {
  const server = testDatabaseServer(process.env)
  console.log(
    server === undefined
      ? 'scenario database: starting postgres:16-alpine'
      : 'scenario database: a template database on TEST_DATABASE_URL',
  )
  database = await startTestDatabase()
  // Migrated once, and closed before any file copies it: a copy needs no other connection to it.
  const template = createDb(database.url)
  try {
    await runMigrations(template)
  } finally {
    await template.destroy()
  }
  provide('scenarioMaintenanceUrl', server ?? withDatabase(database.url, 'postgres'))
  provide('scenarioTemplate', new URL(database.url).pathname.slice(1))
}

export async function teardown(): Promise<void> {
  await database?.stop()
}
