// The launcher as `./run dev` starts each part: a real Node, detached and hidden, its output
// appended to the part's log. npm is a stand-in, found through `npm_execpath` with no npm on PATH.
import { spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { partStart } from '../../scripts/run.js'

/** Starts the launcher for `part` with `partStart`'s options, and waits for its exit. */
async function launch(part: string, env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), 'run-part-'))
  const log = join(dir, `${part || 'none'}.log`)
  const fd = openSync(log, 'a')
  const start = partStart(part, fd)
  const child = spawn(start.file, start.args, { ...start.options, env })
  closeSync(fd)
  const code = await new Promise<number | null>((done) => child.on('exit', (c) => done(c)))
  return { code, log: readFileSync(log, 'utf8') }
}

/**
 * This environment with no PATH, and npm's script a stand-in. Both are dropped in any spelling:
 * vitest's workers on Windows spell every key in capitals, and a child given `NPM_EXECPATH` and
 * `npm_execpath` reads the first.
 */
function standInNpm(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'npm-stand-in-'))
  writeFileSync(
    join(dir, 'npm-cli.js'),
    "console.log('npm got: ' + process.argv.slice(2).join(' ')); process.exit(3)\n",
  )
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !['PATH', 'NPM_EXECPATH'].includes(key.toUpperCase()),
    ),
  )
  return {
    ...env,
    PATH: mkdtempSync(join(tmpdir(), 'empty-path-')),
    npm_execpath: join(dir, 'npm-cli.js'),
  }
}

describe('the launcher', () => {
  it('starts npm for its part and exits with its code', async () => {
    const { code, log } = await launch('web', standInNpm())
    expect(log).toContain('npm got: run --workspace web dev')
    expect(code).toBe(3)
  })

  it("starts the runner's entry from the checkout", async () => {
    // No RUNNER_KEY, so the runner refuses before it reaches any board.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'RUNNER_KEY'),
    )
    const { code, log } = await launch('runner', {
      ...env,
      BOARD_HOME: mkdtempSync(join(tmpdir(), 'board-home-')),
    })
    expect(log).toContain('RUNNER_KEY is required')
    expect(code).toBe(1)
  })

  it('refuses an unknown part, into the log', async () => {
    const { code, log } = await launch('nope', standInNpm())
    expect(log).toContain('run-part: unknown part "nope"; expected server, web or runner')
    expect(code).toBe(1)
  })
})
