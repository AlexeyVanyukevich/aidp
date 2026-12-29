import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { createDb } from '../../src/db/client.js'
import { migrations } from '../../src/db/migrations/index.js'
import { fileDatabaseUrl } from './file-database.js'
import { closeTestDb, getTestDb, TEST_RUNNER_KEY } from './helpers.js'

/** This file's database name: each database here is named after it, so runs never collide. */
const OWN = new URL(fileDatabaseUrl()!).pathname.slice(1)
const SUFFIXES = [
  'pending',
  'gh_bin',
  'failing',
  'migrate',
  'sigterm',
  'sigterm_stream',
  'sigterm_twice',
] as const

afterAll(async () => {
  // On a server shared between runs, nothing of this file may stay behind.
  for (const suffix of SUFFIXES)
    await sql`drop database if exists ${sql.id(`${OWN}_${suffix}`)} with (force)`.execute(
      getTestDb(),
    )
  await closeTestDb()
})

const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
    probe.on('error', reject)
  })

/** A database of its own, migrated up to `upTo` only, so the latest migration is pending. */
async function pendingDatabase(
  suffix: (typeof SUFFIXES)[number],
  breakLatest: boolean,
): Promise<string> {
  const name = `${OWN}_${suffix}`
  await sql`create database ${sql.id(name)}`.execute(getTestDb())
  const url = new URL(fileDatabaseUrl()!)
  url.pathname = `/${name}`
  const db = createDb(url.toString())
  try {
    const migrator = new Migrator({ db, provider: { getMigrations: async () => migrations } })
    const { error } = await migrator.migrateTo('002_pause_and_resume')
    if (error) throw error
    // 003 adds `runs.note`: a column already there makes its `up` throw a database error.
    if (breakLatest) await sql`alter table runs add column note text`.execute(db)
  } finally {
    await db.destroy()
  }
  return url.toString()
}

const env = (databaseUrl: string, port: number) => ({
  ...process.env,
  DATABASE_URL: databaseUrl,
  RUNNER_KEY: TEST_RUNNER_KEY,
  PORT: String(port),
  LOG_LEVEL: 'error',
})

const applied = async (databaseUrl: string) => {
  const db = createDb(databaseUrl)
  try {
    const { rows } = await sql<{ name: string }>`select name from kysely_migration`.execute(db)
    return rows.map((row) => row.name)
  } finally {
    await db.destroy()
  }
}

const listening = async (port: number) =>
  fetch(`http://127.0.0.1:${port}/api/health`).then(
    (response) => response.ok,
    () => false,
  )

describe('starting the server', () => {
  it('applies a pending migration before it answers', async () => {
    const databaseUrl = await pendingDatabase('pending', false)
    const port = await freePort()
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: SERVER_DIR,
      env: env(databaseUrl, port),
      stdio: 'ignore',
    })
    try {
      const deadline = Date.now() + 60_000
      while (!(await listening(port)) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await listening(port)).toBe(true)
      expect(await applied(databaseUrl)).toContain('003_drafted_specs')
    } finally {
      child.kill()
    }
  })

  // AC11: a gh the server cannot find is a warning, not a reason not to start.
  it('AC11: starts and answers when GH_BIN names nothing, logging one line about it', async () => {
    const databaseUrl = await pendingDatabase('gh_bin', false)
    const port = await freePort()
    const missing = fileURLToPath(new URL('../../no-such-gh/gh.exe', import.meta.url))
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: SERVER_DIR,
      env: { ...env(databaseUrl, port), LOG_LEVEL: 'warn', GH_BIN: missing },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
    try {
      const deadline = Date.now() + 60_000
      while (!(await listening(port)) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await listening(port)).toBe(true)
      const lines = output.split('\n').filter((line) => line.includes('GH_BIN='))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('does not exist')
      expect(lines[0]).not.toContain('pull requests cannot be read')
    } finally {
      child.kill()
    }
  })

  it('exits without listening when a migration fails, naming it and the database’s error', () => {
    return (async () => {
      const databaseUrl = await pendingDatabase('failing', true)
      const port = await freePort()
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
        cwd: SERVER_DIR,
        env: env(databaseUrl, port),
        encoding: 'utf8',
        timeout: 60_000,
      })
      expect(result.status).not.toBe(0)
      expect(result.status).not.toBeNull()
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('003_drafted_specs')
      expect(output).toMatch(/note.*already exists/)
      expect(await listening(port)).toBe(false)
      expect(await applied(databaseUrl)).not.toContain('003_drafted_specs')
    })()
  })

  // R6: SIGTERM ends the server with exit code 0; Windows has no graceful SIGTERM.
  describe.skipIf(process.platform === 'win32')('SIGTERM', () => {
    const start = async (suffix: 'sigterm' | 'sigterm_stream' | 'sigterm_twice') => {
      const databaseUrl = await pendingDatabase(suffix, false)
      const port = await freePort()
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
        cwd: SERVER_DIR,
        env: env(databaseUrl, port),
        stdio: 'ignore',
      })
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
        child.on('exit', (code, signal) => resolve({ code, signal })),
      )
      const deadline = Date.now() + 60_000
      while (!(await listening(port)) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await listening(port)).toBe(true)
      return { child, port, exited }
    }

    it('AC7: exits with code 0 and stops answering', async () => {
      const { child, port, exited } = await start('sigterm')
      try {
        child.kill('SIGTERM')
        expect(await exited).toEqual({ code: 0, signal: null })
        expect(await listening(port)).toBe(false)
      } finally {
        child.kill('SIGKILL')
      }
    })

    it('exits with code 0 when SIGTERM arrives twice', async () => {
      const { child, exited } = await start('sigterm_twice')
      try {
        child.kill('SIGTERM')
        child.kill('SIGTERM')
        expect(await exited).toEqual({ code: 0, signal: null })
      } finally {
        child.kill('SIGKILL')
      }
    })

    it('AC8: exits with code 0 within 5 s while an /api/stream reader is open', async () => {
      const { child, port, exited } = await start('sigterm_stream')
      const controller = new AbortController()
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
          signal: controller.signal,
        })
        expect(response.status).toBe(200)
        const startedAt = Date.now()
        child.kill('SIGTERM')
        const result = await Promise.race([
          exited,
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
        ])
        expect(result).toEqual({ code: 0, signal: null })
        expect(Date.now() - startedAt).toBeLessThan(5_000)
      } finally {
        controller.abort()
        child.kill('SIGKILL')
      }
    })
  })

  it('names the migration under `npm run migrate` too', async () => {
    const databaseUrl = await pendingDatabase('migrate', true)
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/db/migrate.ts'], {
      cwd: SERVER_DIR,
      env: env(databaseUrl, 0),
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(result.status).not.toBe(0)
    const output = `${result.stdout}${result.stderr}`
    expect(output).toContain('003_drafted_specs')
    expect(output).toMatch(/note.*already exists/)
  })
})
