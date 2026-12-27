import { createDb } from '../src/db/client.js'
import { handOver } from '../src/modules/auth/users.service.js'

const [email, ...rest] = process.argv.slice(2)
if (email === undefined) {
  console.error('usage: project-hand-over <email> [key...]')
  process.exit(2)
}
const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')
const db = createDb(databaseUrl)
try {
  const { keys, failed } = await handOver(db, email, rest)
  console.log(`${email} now owns: ${keys.length === 0 ? 'no project' : keys.join(', ')}`)
  console.log(`Runs of the previous owner failed: ${failed}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  await db.destroy()
}
