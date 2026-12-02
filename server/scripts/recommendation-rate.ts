import { parseArgs } from 'node:util'
import { createDb } from '../src/db/client.js'
import {
  countRecommendationChoices,
  formatRecommendationRate,
} from '../src/modules/approvals/recommendation-rate.js'

const { values } = parseArgs({ options: { since: { type: 'string' }, before: { type: 'string' } } })
const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')
const db = createDb(databaseUrl)
try {
  const result = await countRecommendationChoices(db, {
    ...(values.since === undefined ? {} : { since: values.since }),
    ...(values.before === undefined ? {} : { before: values.before }),
  })
  console.log(formatRecommendationRate(result).join('\n'))
} finally {
  await db.destroy()
}
