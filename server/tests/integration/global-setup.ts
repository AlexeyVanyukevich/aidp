import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { createDb } from '../../src/db/client.js'
import { runMigrations } from '../../src/db/migrate.js'
import { copyPrefix } from '../copy-names.js'
import { sweepCopies } from '../database-copies.js'
import { startTestDatabase, type TestDatabase } from '../test-database.js'

let database: TestDatabase | undefined
let home: string | undefined

declare module 'vitest' {
  export interface ProvidedContext {
    /** A connection to the maintenance database, where each file makes its copy. */
    maintenanceUrl: string
    /** The migrated database every file copies. It refuses connections. */
    templateName: string
    /** The temporary directory that holds each file's `BOARD_HOME`. */
    suiteHome: string
  }
}

interface GlobalSetupContext {
  provide: <K extends keyof import('vitest').ProvidedContext>(key: K, value: string) => void
}

const templateName = () => new URL(database!.url).pathname.slice(1)

export async function setup({ provide }: GlobalSetupContext): Promise<void> {
  database = await startTestDatabase()
  const db = createDb(database.url)
  try {
    await runMigrations(db)
  } finally {
    await db.destroy()
  }
  // Closed to connections, so a copy is never refused because a file holds one.
  const client = new pg.Client({ connectionString: database.maintenanceUrl })
  await client.connect()
  try {
    await client.query(`alter database "${templateName()}" with allow_connections false`)
  } finally {
    await client.end()
  }
  provide('maintenanceUrl', database.maintenanceUrl)
  provide('templateName', templateName())
  // After the database is made, so a failed start leaves no directory behind.
  home = mkdtempSync(join(tmpdir(), 'aidp-suite-'))
  process.env.BOARD_HOME = home
  provide('suiteHome', home)
}

export async function teardown(): Promise<void> {
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
  if (database === undefined) return
  // What a file that failed left behind, before the template or the container goes.
  await sweepCopies(database.maintenanceUrl, copyPrefix(templateName()))
  await database.stop()
}
