import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb } from '../../src/db/client.js'
import { runMigrations } from '../../src/db/migrate.js'
import { startTestDatabase, type TestDatabase } from '../test-database.js'

let database: TestDatabase | undefined
let home: string | undefined

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string
  }
}

interface GlobalSetupContext {
  provide: <K extends keyof import('vitest').ProvidedContext>(key: K, value: string) => void
}

export async function setup({ provide }: GlobalSetupContext): Promise<void> {
  database = await startTestDatabase()
  const databaseUrl = database.url
  const db = createDb(databaseUrl)
  try {
    await runMigrations(db)
  } finally {
    await db.destroy()
  }
  provide('databaseUrl', databaseUrl)
  // After the database is made, so a failed start leaves no directory behind.
  home = mkdtempSync(join(tmpdir(), 'aidp-suite-'))
  process.env.BOARD_HOME = home
}

export async function teardown(): Promise<void> {
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
  await database?.stop()
}
