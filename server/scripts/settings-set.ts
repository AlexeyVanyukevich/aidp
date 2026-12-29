import { createDb } from '../src/db/client.js'
import { SettingRefused, setBoardSetting } from '../src/modules/settings/settings-set.js'

const [name, value] = process.argv.slice(2)
const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')
const db = createDb(databaseUrl)
try {
  console.log(await setBoardSetting(db, name, value))
} catch (error) {
  if (!(error instanceof SettingRefused)) throw error
  console.error(error.message)
  process.exitCode = 1
} finally {
  await db.destroy()
}
