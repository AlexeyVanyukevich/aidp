// `./run`'s readiness check against the real image. On an empty data directory the image runs its
// init scripts against a temporary server that listens on its Unix socket only, then restarts.
import { GenericContainer, Wait } from 'testcontainers'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DB_READY_COMMAND } from '../../scripts/run.js'
import { testDatabaseServer } from '../../server/tests/test-database.js'

const WAITING = 'init script is waiting'
const GO = '/tmp/go'
const INIT_SCRIPT = `#!/bin/sh
echo '${WAITING}'
until [ -e ${GO} ]; do sleep 0.2; done
`

/** The command as it was: without `-h` and its value, `pg_isready` asks over the socket. */
const socketForm = DB_READY_COMMAND.filter(
  (arg, i) => arg !== '-h' && DB_READY_COMMAND[i - 1] !== '-h',
)

describe.skipIf(testDatabaseServer(process.env) !== undefined)('the readiness check', () => {
  it("does not pass while the image's init server is up", { timeout: 300_000 }, async () => {
    const container = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_PASSWORD: 'postgres', POSTGRES_DB: 'board' })
      .withCopyContentToContainer([
        { content: INIT_SCRIPT, target: '/docker-entrypoint-initdb.d/wait.sh', mode: 0o755 },
      ])
      .withWaitStrategy(Wait.forLogMessage(WAITING))
      .withStartupTimeout(120_000)
      .start()
    onTestFinished(async () => {
      await container.stop()
    })
    const exitCode = async (command: readonly string[]) =>
      (await container.exec([...command])).exitCode

    expect(await exitCode(socketForm)).toBe(0)
    expect(await exitCode(DB_READY_COMMAND)).not.toBe(0)

    await container.exec(['touch', GO])
    await expect.poll(() => exitCode(DB_READY_COMMAND), { timeout: 60_000, interval: 500 }).toBe(0)
  })
})
