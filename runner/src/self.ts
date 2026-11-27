import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** `runner/bin/board-cli.mjs`, found by walking up from this file, wherever it is run from. */
function find(): string {
  let dir = import.meta.dirname
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'bin', 'board-cli.mjs')
    if (existsSync(candidate)) return candidate
    dir = dirname(dir)
  }
  throw new Error('bin/board-cli.mjs not found above src/self.ts')
}

/** The runner's entry script. It is always started as `node <CLI_PATH> …`, never on its own. */
export const CLI_PATH = find()
