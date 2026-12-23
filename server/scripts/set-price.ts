import { createDb } from '../src/db/client.js'

/**
 * USD per million tokens, from Anthropic's published price list. `cache_write` is the one-hour
 * rate and `cache_write_5m` the five-minute rate: Claude Code writes one-hour entries, except in
 * the Verify and help sessions, where the runner makes it write five-minute ones.
 */
const [
  model,
  input,
  output,
  cacheRead,
  cacheWrite,
  cacheWrite5m,
  effectiveFrom = new Date().toISOString().slice(0, 10),
] = process.argv.slice(2)
const numbers = [input, output, cacheRead, cacheWrite, cacheWrite5m].map(Number)
if (
  model === undefined ||
  numbers.some((n) => !Number.isFinite(n) || n < 0) ||
  !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)
) {
  console.error(
    'usage: set-price <model> <input> <output> <cache_read> <cache_write> <cache_write_5m> [YYYY-MM-DD]',
  )
  process.exit(2)
}
const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')
const db = createDb(databaseUrl)
try {
  const [i, o, r, w, w5] = numbers as [number, number, number, number, number]
  await db
    .insertInto('prices')
    .values({
      model,
      effective_from: effectiveFrom,
      input: i,
      output: o,
      cache_read: r,
      cache_write: w,
      cache_write_5m: w5,
    })
    .onConflict((oc) =>
      oc
        .columns(['model', 'effective_from'])
        .doUpdateSet({ input: i, output: o, cache_read: r, cache_write: w, cache_write_5m: w5 }),
    )
    .execute()
  console.log(
    `${model} from ${effectiveFrom}: input ${i}, output ${o}, cache read ${r}, cache write 1h ${w}, 5m ${w5} USD/MTok`,
  )
} finally {
  await db.destroy()
}
