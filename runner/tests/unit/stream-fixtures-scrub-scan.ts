import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type HomeRow = { name: string; pattern: RegExp }

/** The forms a home directory takes in a recording, one row per form. */
export const HOME_ROWS: HomeRow[] = [
  { name: 'posix home', pattern: /\/(?:Users|home)\/[^/\\"\s]+/ },
  {
    name: 'windows home',
    pattern: /[A-Za-z]:(?:\/|\\{1,4})Users(?:\/|\\{1,4})[^/\\"\s]+/i,
  },
  { name: 'home project slug', pattern: /-(?:Users|home)-[^/\\"\s-]+/ },
]

export type Hit = { file: string; row: string }

/** Each `.ndjson` and `.stderr` file of `dir` holding a home directory, with the row it matched. */
export function scanHomePaths(dir: string): Hit[] {
  const hits: Hit[] = []
  for (const file of readdirSync(dir).sort()) {
    if (!/\.(ndjson|stderr)$/.test(file)) continue
    const text = readFileSync(join(dir, file), 'utf8')
    for (const row of HOME_ROWS) if (row.pattern.test(text)) hits.push({ file, row: row.name })
  }
  return hits
}
