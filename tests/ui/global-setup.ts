import { startTestDatabase } from '../../server/tests/test-database.js'
import { DATABASE_URL_VARIABLE, REPO, runTool } from './stack-support.js'

/**
 * Once for the run: the web app is built and one PostgreSQL started. Each worker's fixtures
 * (`fixtures.ts`) make the rest of its stack: database, server, runner and repositories.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const build = await runTool('npm', ['run', '--workspace', 'web', 'build'], process.env)
  if (build.status !== 0)
    throw new Error(`The web app did not build in ${REPO}:\n${build.stdout}\n${build.stderr}`)
  const db = await startTestDatabase()
  process.env[DATABASE_URL_VARIABLE] = db.url
  // Playwright runs this after every worker has ended, and so after each has dropped its databases.
  return db.stop
}
