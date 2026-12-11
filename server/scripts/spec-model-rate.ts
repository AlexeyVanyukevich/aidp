import { parseArgs } from 'node:util'
import { createDb } from '../src/db/client.js'
import { countSpecRuns, formatSpecModelRate } from '../src/modules/approvals/spec-model-rate.js'

const { values } = parseArgs({ options: { since: { type: 'string' }, before: { type: 'string' } } })
const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')
const db = createDb(databaseUrl)
try {
  const result = await countSpecRuns(db, {
    ...(values.since === undefined ? {} : { since: values.since }),
    ...(values.before === undefined ? {} : { before: values.before }),
  })
  console.log(formatSpecModelRate(result).join('\n'))
} finally {
  await db.destroy()
}
