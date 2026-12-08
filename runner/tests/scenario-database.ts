import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { sql } from 'kysely'
import { createDb } from '../../server/src/db/client.js'
import { runMigrations } from '../../server/src/db/migrate.js'

/** The migrated database every scenario file copies its own database from. */
export const TEMPLATE_DATABASE = 'scenario_template'

declare module 'vitest' {
  export interface ProvidedContext {
    /** A connection to the maintenance database `postgres`, where each file creates its database. */
    scenarioMaintenanceUrl: string
  }
}

interface GlobalSetupContext {
  provide: <K extends keyof import('vitest').ProvidedContext>(key: K, value: string) => void
}

let container: StartedPostgreSqlContainer | undefined

const withDatabase = (uri: string, name: string): string => {
  const url = new URL(uri)
  url.pathname = `/${name}`
  return url.toString()
}

export async function setup({ provide }: GlobalSetupContext): Promise<void> {
  console.log('scenario database: starting postgres:16-alpine')
  container = await new PostgreSqlContainer('postgres:16-alpine').start()
  const maintenanceUrl = withDatabase(container.getConnectionUri(), 'postgres')
  const maintenance = createDb(maintenanceUrl)
  try {
    await sql.raw(`create database ${TEMPLATE_DATABASE}`).execute(maintenance)
  } finally {
    await maintenance.destroy()
  }
  // Migrated once, and closed before any file copies it: a copy needs no other connection to it.
  const template = createDb(withDatabase(maintenanceUrl, TEMPLATE_DATABASE))
  try {
    await runMigrations(template)
  } finally {
    await template.destroy()
  }
  provide('scenarioMaintenanceUrl', maintenanceUrl)
}

export async function teardown(): Promise<void> {
  await container?.stop()
}
