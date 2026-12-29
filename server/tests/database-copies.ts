// Making and dropping the copies of the server suite's template. Each act opens one connection to
// the maintenance database and closes it, so no file holds one of the server's 100 while it runs.
import pg from 'pg'

/** PostgreSQL's `object_in_use`: a connection to the template is still closing. */
const IN_USE = '55006'
const ATTEMPTS = 40
const RETRY_MS = 250

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

async function connected<T>(url: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

const drop = (client: pg.Client, name: string) =>
  client.query(`drop database if exists ${quoted(name)} with (force)`)

export async function createCopy(
  maintenanceUrl: string,
  name: string,
  template: string,
): Promise<void> {
  await connected(maintenanceUrl, async (client) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await client.query(`create database ${quoted(name)} template ${quoted(template)}`)
        return
      } catch (error) {
        const inUse = (error as { code?: string }).code === IN_USE
        if (!inUse || attempt >= ATTEMPTS) throw error
        await new Promise((done) => setTimeout(done, RETRY_MS))
      }
    }
  })
}

export async function dropCopy(maintenanceUrl: string, name: string): Promise<void> {
  await connected(maintenanceUrl, (client) => drop(client, name))
}

/** Drops every database whose name starts with `prefix`: what a failed file left behind. */
export async function sweepCopies(maintenanceUrl: string, prefix: string): Promise<void> {
  await connected(maintenanceUrl, async (client) => {
    const { rows } = await client.query<{ datname: string }>(
      'select datname from pg_database where starts_with(datname, $1)',
      [prefix],
    )
    for (const { datname } of rows) await drop(client, datname)
  })
}
