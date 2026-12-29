// A database for a suite, and the means to take it away. With `TEST_DATABASE_URL` naming a
// PostgreSQL server, a fresh database is made on it and dropped afterwards: CI's Windows and macOS
// runners have PostgreSQL but cannot run a Linux container. Without it, a `postgres:16-alpine`
// container is started, as everywhere else. Either way the tests run against a real PostgreSQL.
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { PostgreSqlContainer } from '@testcontainers/postgresql'

export interface TestDatabase {
  url: string
  /** A database to make and drop others from, on the same server. */
  maintenanceUrl: string
  stop: () => Promise<void>
}

/** The server named by `TEST_DATABASE_URL`, or `undefined` when it is unset or blank. */
export function testDatabaseServer(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.TEST_DATABASE_URL?.trim()
  return value === undefined || value === '' ? undefined : value
}

/** `aidp_test_` and 32 lowercase hex digits: 42 bytes, under PostgreSQL's 63. */
export function testDatabaseName(bytes: Buffer = randomBytes(16)): string {
  return `aidp_test_${bytes.toString('hex')}`
}

/** `url` with its database name replaced by `name`, everything else as it was. */
export function withDatabase(url: string, name: string): string {
  const parsed = new URL(url)
  parsed.pathname = `/${name}`
  return parsed.toString()
}

async function onServer(url: string, statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(statement)
  } finally {
    await client.end()
  }
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

export async function startTestDatabase(
  env: NodeJS.ProcessEnv = process.env,
): Promise<TestDatabase> {
  const server = testDatabaseServer(env)
  if (server === undefined) {
    // A test database is thrown away with its container: nothing is worth waiting for a disk.
    const container = await new PostgreSqlContainer('postgres:16-alpine')
      .withCommand([
        'postgres',
        '-c',
        'fsync=off',
        '-c',
        'synchronous_commit=off',
        '-c',
        'full_page_writes=off',
      ])
      .start()
    const url = container.getConnectionUri()
    return {
      url,
      maintenanceUrl: withDatabase(url, 'postgres'),
      stop: async () => {
        await container.stop()
      },
    }
  }
  const name = testDatabaseName()
  // Settings of their own, as the alpine container's, so text sorts the same whatever the server.
  await onServer(
    server,
    `create database ${quoted(name)} template template0 encoding 'UTF8' locale 'C'`,
  )
  return {
    url: withDatabase(server, name),
    maintenanceUrl: server,
    stop: () => onServer(server, `drop database if exists ${quoted(name)} with (force)`),
  }
}
