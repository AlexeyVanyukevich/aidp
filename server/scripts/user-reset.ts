import { createDb } from '../src/db/client.js'
import { resetUser } from '../src/modules/auth/users.service.js'

const [email, ...rest] = process.argv.slice(2)
if (email === undefined) {
  console.error('usage: user-reset <email>')
  process.exit(2)
}
const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')
const db = createDb(databaseUrl)
try {
  void rest
  const user = await resetUser(db, email)
  console.log(`${user.email} can sign in once with the password ${user.password}`)
  console.log('Their sessions are gone; the password is shown only now.')
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  await db.destroy()
}
