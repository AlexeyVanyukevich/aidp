import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLI_PATH } from '../../src/self.js'
import { spawnEnding } from './spawned.js'

/** How a stand-in root's `tsx` behaves: a loader that does nothing, one that throws, or none. */
type Loader = 'quiet' | 'throws' | 'missing'

/**
 * A copy of `board-cli.mjs` in a stand-in root, beside a stand-in `node_modules/tsx` and a
 * `runner/src/cli.ts` whose body is given. Node runs the `.ts` by stripping its types, so the
 * stand-in needs no real tsx. Returns the copy and the root.
 */
function standIn(cli: string, loader: Loader = 'quiet'): { wrapper: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'wrapper-'))
  mkdirSync(join(root, 'runner/bin'), { recursive: true })
  mkdirSync(join(root, 'runner/src'), { recursive: true })
  const wrapper = join(root, 'runner/bin/board-cli.mjs')
  copyFileSync(CLI_PATH, wrapper)
  writeFileSync(join(root, 'runner/src/cli.ts'), cli)
  if (loader !== 'missing') {
    mkdirSync(join(root, 'node_modules/tsx'), { recursive: true })
    writeFileSync(
      join(root, 'node_modules/tsx/package.json'),
      JSON.stringify({ name: 'tsx', type: 'module', exports: { '.': './loader.mjs' } }),
    )
    writeFileSync(
      join(root, 'node_modules/tsx/loader.mjs'),
      loader === 'throws' ? "throw new Error('stand-in loader failed')\n" : '',
    )
  }
  return { wrapper, root }
}

/** The repository's own `@board/platform`, which `board-cli daemon` imports. */
const PLATFORM = join(dirname(CLI_PATH), '..', '..', 'platform')

/** A stand-in `cli.ts` that copies stdin to stdout, writes to stderr and exits with `status`. */
const echoing = (status: number) => `import { readFileSync } from 'node:fs'
process.stdout.write(readFileSync(0, 'utf8'))
process.stderr.write('stand-in stderr\\n')
process.exit(${status})
`

const run = (wrapper: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
  spawnSync(process.execPath, [wrapper, ...args], {
    input: 'piped input',
    encoding: 'utf8',
    env,
  })

describe('board-cli.mjs', () => {
  interface Row {
    name: string
    args: string[]
    exits: number
    loader?: Loader
    status: number
  }
  const ROWS: Row[] = [
    { name: 'guard failing with 1 exits 2', args: ['guard'], exits: 1, status: 2 },
    { name: 'guard succeeding exits 0', args: ['guard'], exits: 0, status: 0 },
    { name: 'event failing with 1 exits 1', args: ['event', 'PostToolUse'], exits: 1, status: 1 },
    { name: 'event succeeding exits 0', args: ['event', 'PostToolUse'], exits: 0, status: 0 },
  ]
  it.each(ROWS)('$name', ({ args, exits, status }) => {
    const { wrapper } = standIn(echoing(exits))
    const result = run(wrapper, args)
    expect(result.status).toBe(status)
    expect(result.stdout).toBe('piped input')
    expect(result.stderr).toContain('stand-in stderr')
  })

  // AC1: a guard whose TypeScript cannot load refuses the call, however the load fails.
  const LOAD_FAILURES: { name: string; loader: Loader; cli: string | null }[] = [
    { name: 'the loader throws', loader: 'throws', cli: echoing(0) },
    { name: 'tsx is missing', loader: 'missing', cli: echoing(0) },
    { name: 'the runner does not parse', loader: 'quiet', cli: 'this is not { valid\n' },
  ]
  it.each(LOAD_FAILURES)('AC1: guard exits 2 when $name', ({ loader, cli }) => {
    const { wrapper } = standIn(cli ?? '', loader)
    expect(run(wrapper, ['guard']).status).toBe(2)
  })

  it('starts as a node script from any working directory', () => {
    const { wrapper } = standIn(echoing(0))
    const result = spawnSync(process.execPath, [wrapper, 'event', 'SubagentStop'], {
      cwd: tmpdir(),
      input: 'x',
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
  })
})

/**
 * A stand-in daemon that exits with a scripted sequence of statuses, one per start (the last
 * repeats), logging each start to `calls`. `body` runs before the exit.
 */
function scripted(statuses: number[], body: string | ((root: string) => string) = '') {
  const holder = standIn('')
  // `board-cli daemon` imports it; a junction needs no rights on Windows, and is a link elsewhere.
  mkdirSync(join(holder.root, 'node_modules/@board'), { recursive: true })
  symlinkSync(PLATFORM, join(holder.root, 'node_modules/@board/platform'), 'junction')
  // Its own BOARD_HOME, so no row reads or removes the owner's stop request.
  const home = join(holder.root, 'home')
  mkdirSync(home)
  const calls = join(holder.root, 'calls')
  writeFileSync(
    join(holder.root, 'runner/src/cli.ts'),
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(calls)}, 'call\\n')
const n = readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').length
const statuses = ${JSON.stringify(statuses)}
${typeof body === 'string' ? body : body(holder.root)}
process.exit(statuses[Math.min(n, statuses.length) - 1])
`,
  )
  const count = () =>
    existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0
  const env = (extra: NodeJS.ProcessEnv = {}) => ({ ...process.env, BOARD_HOME: home, ...extra })
  const request = join(home, 'runner.stop')
  return { wrapper: holder.wrapper, root: holder.root, count, env, request }
}

const FAST = { BOARD_CLI_RETRY_SECONDS: '0' }
const SLEEP = 'await new Promise((done) => setTimeout(done, 30_000))'

describe('board-cli.mjs running the daemon', () => {
  interface Sequence {
    name: string
    statuses: number[]
    calls: number
    status: number
    stderr: string | null
  }
  const SEQUENCES: Sequence[] = [
    { name: '75, 0', statuses: [75, 0], calls: 2, status: 0, stderr: null },
    { name: '1', statuses: [1], calls: 1, status: 1, stderr: null },
    {
      name: '75, 1, 0',
      statuses: [75, 1, 0],
      calls: 3,
      status: 0,
      stderr: "board-cli: the runner's code did not start (exit 1); retrying in",
    },
  ]
  it.each(SEQUENCES)('AC2: $name', (row) => {
    const { wrapper, count, env } = scripted(row.statuses)
    const result = run(wrapper, ['daemon'], env(FAST))
    expect(count()).toBe(row.calls)
    expect(result.status).toBe(row.status)
    if (row.stderr !== null) expect(result.stderr).toContain(row.stderr)
    else expect(result.stderr).not.toContain('did not start')
  })

  // An empty value, as a blank line in .env gives, is the default, as `${VAR:-10}` made it in sh.
  it.each([
    { name: 'unset', value: undefined, waits: true },
    { name: 'empty', value: '', waits: true },
    { name: '0', value: '0', waits: false },
  ])('BOARD_CLI_RETRY_SECONDS $name: waits between retries is $waits', ({ value, waits }) => {
    const { wrapper, env: envOf } = scripted([75, 1], 'if (n >= 3) process.exit(0)')
    const env: NodeJS.ProcessEnv = envOf()
    delete env.BOARD_CLI_RETRY_SECONDS
    if (value !== undefined) env.BOARD_CLI_RETRY_SECONDS = value
    const result = spawnSync(process.execPath, [wrapper, 'daemon'], {
      encoding: 'utf8',
      env,
      timeout: 9_000,
    })
    expect(result.stderr).toContain(`retrying in ${waits ? 10 : 0} s`)
    // With no wait the third start exits 0 inside the 9 s the test allows, on a loaded machine too.
    // A wait of 10 s outlasts them: the timeout stops the wrapper, which on macOS and Ubuntu
    // catches the SIGTERM and exits 143, and on Windows is ended outright.
    expect(result.status === 0).toBe(!waits)
  })

  it('retries every later failure, not only the first after a restart', () => {
    const { wrapper, count, env } = scripted([75, 1, 2, 0])
    const result = run(wrapper, ['daemon'], env(FAST))
    expect(count()).toBe(4)
    expect(result.stderr).toContain('(exit 1)')
    expect(result.stderr).toContain('(exit 2)')
  })

  it('still starts the daemon a second time when the first start rewrites the wrapper', () => {
    const { wrapper, count, env } = scripted(
      [75, 0],
      (root) =>
        `if (n === 1) writeFileSync(${JSON.stringify(join(root, 'runner/bin/board-cli.mjs'))}, "console.error('rewritten'); process.exit(99)\\n")`,
    )
    const result = run(wrapper, ['daemon'], env(FAST))
    expect(count()).toBe(2)
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('rewritten')
  })

  // AC3, as far as a test can take it: process groups and SIGTERM exist only on macOS and Ubuntu.
  // The signal goes to the wrapper's process group, as a terminal's Ctrl-C does when the daemon is
  // started alone, and as ./run stop's endTree does once its stop request has gone unanswered.
  const SIGNALS: { name: string; statuses: number[]; body: string; signal: NodeJS.Signals }[] = [
    { name: 'SIGTERM while the daemon runs', statuses: [0], body: SLEEP, signal: 'SIGTERM' },
    { name: 'SIGINT while the daemon runs', statuses: [0], body: SLEEP, signal: 'SIGINT' },
    { name: 'SIGTERM during the wait after 75, 1', statuses: [75, 1], body: '', signal: 'SIGTERM' },
  ]
  it.skipIf(process.platform === 'win32').each(SIGNALS)(
    'AC3: $name ends the wrapper and starts nothing',
    async (row) => {
      const { wrapper, count, env } = scripted(row.statuses, row.body)
      const during = row.statuses.length > 1
      const child = spawnEnding(process.execPath, [wrapper, 'daemon'], {
        stdio: 'ignore',
        env: env({ BOARD_CLI_RETRY_SECONDS: during ? '30' : '0' }),
      })
      const ended = new Promise<void>((done) => child.on('close', () => done()))
      const reached = during ? 2 : 1
      for (let i = 0; i < 200 && count() < reached; i++) await new Promise((r) => setTimeout(r, 25))
      await new Promise((r) => setTimeout(r, 200))
      const before = count()
      process.kill(-child.pid!, row.signal)
      await ended
      await new Promise((r) => setTimeout(r, 300))
      expect(count()).toBe(before)
    },
  )

  // AIDP-265 R6: a stand-in daemon that records any signal it gets, and exits once the stop
  // request is there, as the daemon's own watch makes it.
  const awaitsRequest = (root: string) =>
    `for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => writeFileSync(${JSON.stringify(join(root, 'signalled'))}, signal))
const { existsSync } = await import('node:fs')
while (!existsSync(${JSON.stringify(join(root, 'home', 'runner.stop'))})) await new Promise((done) => setTimeout(done, 50))`
  const started = async (count: () => number) => {
    for (let i = 0; i < 200 && count() < 1; i++) await new Promise((r) => setTimeout(r, 25))
    await new Promise((r) => setTimeout(r, 200))
  }

  it('AC10: a stop request ends the loop, starts nothing more, and is removed', async () => {
    // 75 would start the daemon again: the request stands, so it does not.
    const { wrapper, root, count, env, request } = scripted([75], awaitsRequest)
    const child = spawnEnding(process.execPath, [wrapper, 'daemon'], {
      stdio: 'ignore',
      env: env(FAST),
    })
    const ended = new Promise<number | null>((done) => child.on('close', (code) => done(code)))
    await started(count)
    writeFileSync(request, '')
    expect(await ended).toBe(75)
    expect(count()).toBe(1)
    expect(existsSync(request)).toBe(false)
    expect(existsSync(join(root, 'signalled'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'] as const)(
    'AC11: %s sent to the wrapper alone writes the request and signals no daemon',
    async (signal) => {
      const { wrapper, root, count, env, request } = scripted([0], awaitsRequest)
      const child = spawnEnding(process.execPath, [wrapper, 'daemon'], {
        stdio: 'ignore',
        env: env(FAST),
      })
      const ended = new Promise<number | null>((done) => child.on('close', (code) => done(code)))
      await started(count)
      child.kill(signal)
      expect(await ended).toBe(0)
      expect(count()).toBe(1)
      expect(existsSync(join(root, 'signalled'))).toBe(false)
      expect(existsSync(request)).toBe(false)
    },
  )

  it('AC11: removes a request left from before, and runs the daemon as usual', () => {
    const { wrapper, count, env, request } = scripted([75, 0])
    writeFileSync(request, '')
    const result = run(wrapper, ['daemon'], env(FAST))
    expect(result.status).toBe(0)
    expect(count()).toBe(2)
  })

  it('AC17: keeps the stop request of a hosted board in that board’s own home', async () => {
    const holder = scripted([75], awaitsRequest)
    const userHome = join(holder.root, 'user')
    const boardsHome = join(userHome, '.aidp/boards/board.example.com')
    mkdirSync(boardsHome, { recursive: true })
    const request = join(boardsHome, 'runner.stop')
    const other = join(userHome, '.aidp/runner.stop')
    writeFileSync(request, '')
    writeFileSync(other, '')
    writeFileSync(
      join(holder.root, 'runner/src/cli.ts'),
      `import { appendFileSync, existsSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(holder.root, 'calls'))}, 'call\\n')
while (!existsSync(${JSON.stringify(request)})) await new Promise((done) => setTimeout(done, 50))
process.exit(75)
`,
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      BOARD_URL: 'https://board.example.com',
      BOARD_HOME: '',
    }
    // A wrapper that watches the wrong home starts the stand-in again and again: it is ended.
    const child = spawnEnding(process.execPath, [holder.wrapper, 'daemon'], {
      stdio: 'ignore',
      env,
    })
    const ended = new Promise<number | null>((done) => child.on('close', (code) => done(code)))
    await started(holder.count)
    // The old request was removed, or the stand-in would have gone and the loop ended with it.
    expect(existsSync(request)).toBe(false)
    writeFileSync(request, '')
    expect(await ended).toBe(75)
    expect(holder.count()).toBe(1)
    expect(existsSync(request)).toBe(false)
    expect(existsSync(other)).toBe(true)
  }, 20_000)
})
