import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isAlive, nodeHost } from '@board/platform'
import { afterEach, describe, expect, it } from 'vitest'
import { runTestCommand } from '../../src/test-command.js'

describe('runTestCommand', () => {
  it.each([
    ['a passing command', 'echo ok', 0, 'ok\n'],
    ['a failing command', 'echo broken >&2; exit 3', 3, 'broken\n'],
  ])('reports %s with its output', async (_name, command, exitCode, output) => {
    const run = await runTestCommand(command, tmpdir(), { timeoutMs: 10_000 })
    expect(run).toMatchObject({ exitCode, timedOut: false, output, truncated: false })
  })

  // Git for Windows' bash on Windows, sh elsewhere: either way the shell's usual tools are there.
  it(`AC11: runs the command in the platform's shell (${process.platform})`, async () => {
    // A directory of its own: listing the shared temporary one takes as long as it has entries.
    const dir = mkdtempSync(join(tmpdir(), 'aidp-shell-'))
    try {
      const run = await runTestCommand(
        'ls . >/dev/null && echo found | grep -q found && exit 3',
        dir,
        { timeoutMs: 30_000 },
      )
      expect(run).toMatchObject({ exitCode: 3, timedOut: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  interface FloodRow {
    name: string
    command: string
    maxBytes?: number
    truncated: boolean
    startsWith?: string
    endsWith?: string
    atMost?: number
  }
  const FLOODS: FloodRow[] = [
    {
      name: 'keeps the head of 300,000 bytes under the default cap',
      command: 'echo HEAD-LINE; yes line | head -c 300000',
      truncated: false,
      startsWith: 'HEAD-LINE',
    },
    {
      name: 'keeps only the last 1 MiB of 2,000,000 bytes',
      command: 'yes line | head -c 2000000; echo THE-END',
      truncated: true,
      endsWith: 'THE-END\n',
      atMost: 1_048_576,
    },
    {
      name: 'an explicit maxBytes wins',
      command: 'yes line | head -c 5000',
      maxBytes: 1_000,
      truncated: true,
      atMost: 1_000,
    },
  ]
  // Review Focus 5: megabytes of output keep only their tail.
  it.each(FLOODS)('$name', async (row) => {
    const run = await runTestCommand(row.command, tmpdir(), {
      timeoutMs: 30_000,
      ...(row.maxBytes === undefined ? {} : { maxBytes: row.maxBytes }),
    })
    expect(run.truncated).toBe(row.truncated)
    if (row.startsWith !== undefined) expect(run.output.startsWith(row.startsWith)).toBe(true)
    if (row.endsWith !== undefined) expect(run.output.endsWith(row.endsWith)).toBe(true)
    if (row.atMost !== undefined)
      expect(Buffer.byteLength(run.output)).toBeLessThanOrEqual(row.atMost)
  })

  // Review Focus 5: a command that never ends is stopped, with everything it ran.
  it('stops a command that outlives its timeout, children included', async () => {
    const started = Date.now()
    const run = await runTestCommand('echo started; sleep 30 & sleep 30', tmpdir(), {
      timeoutMs: 300,
    })
    expect(run).toMatchObject({ timedOut: true, exitCode: null })
    expect(run.output).toContain('started')
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  describe('time the machine slept', () => {
    const HOUR = 3_600_000
    const withMarker = async (run: (marker: string, path: string) => Promise<void>) => {
      const dir = mkdtempSync(join(tmpdir(), 'slept-'))
      const marker = join(dir, 'marker')
      try {
        await run(marker, `"${marker.replaceAll('\\', '/')}"`)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    /** Real time, and an hour more from `afterMs` past the marker's writing on. */
    const jumping = (marker: string, afterMs: number) => {
      let jumped = false
      return () => {
        jumped ||= existsSync(marker) && Date.now() - statSync(marker).mtimeMs >= afterMs
        return Date.now() + (jumped ? HOUR : 0)
      }
    }

    it('AC1: a sleep uses up none of the timeout', async () => {
      await withMarker(async (marker, path) => {
        const run = await runTestCommand(`echo > ${path}; sleep 3`, tmpdir(), {
          timeoutMs: 10_000,
          clock: jumping(marker, 500),
        })
        expect(run).toMatchObject({ exitCode: 0, timedOut: false })
        expect(run.sleptMs).toBeGreaterThanOrEqual(3_590_000)
        expect(run.sleptMs).toBeLessThanOrEqual(3_610_000)
        expect(run.durationMs).toBeGreaterThanOrEqual(run.sleptMs)
      })
    }, 30_000)

    it('AC2: the command still times out on its awake time after a sleep', async () => {
      await withMarker(async (marker, path) => {
        const started = Date.now()
        const run = await runTestCommand(`echo > ${path}; sleep 30`, tmpdir(), {
          timeoutMs: 2_000,
          clock: jumping(marker, 500),
        })
        expect(run.timedOut).toBe(true)
        expect(Date.now() - started).toBeLessThan(15_000)
        expect(run.sleptMs).toBeGreaterThanOrEqual(3_590_000)
        expect(run.durationMs - run.sleptMs).toBeGreaterThanOrEqual(2_000)
      })
    }, 30_000)

    it('AC3: a sleep just before the command ends is counted', async () => {
      await withMarker(async (marker, path) => {
        const run = await runTestCommand(`sleep 0.3; echo > ${path}`, tmpdir(), {
          timeoutMs: 10_000,
          clock: () => Date.now() + (existsSync(marker) ? HOUR : 0),
        })
        expect(run.timedOut).toBe(false)
        expect(run.sleptMs).toBeGreaterThanOrEqual(3_590_000)
      })
    }, 30_000)

    it('AC20: the timeout is counted on the clock it is given', async () => {
      const from = Date.now()
      const run = await runTestCommand('sleep 3', tmpdir(), {
        timeoutMs: 2_000,
        clock: () => from + (Date.now() - from) / 4,
      })
      expect(run).toMatchObject({ exitCode: 0, timedOut: false })
    }, 30_000)
  })

  // AIDP-265: a node child and its own child, both holding stdout, each writing its pid to `dir`.
  describe('a command whose children hold its output', () => {
    const NODE = process.execPath.replaceAll('\\', '/')
    const HOLDS = `const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const dir = process.argv[2]
const grandchild = spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1] + '/grandchild', String(process.pid)); setInterval(() => {}, 1000)", dir], { stdio: ['ignore', 'inherit', 'inherit'] })
writeFileSync(dir + '/child', String(process.pid))
setInterval(() => {}, 1000)
`
    const setUpHolding = () => {
      const dir = mkdtempSync(join(tmpdir(), 'holds-'))
      const script = join(dir, 'holds.cjs')
      writeFileSync(script, HOLDS)
      const slashed = (path: string) => path.replaceAll('\\', '/')
      const pids = () =>
        ['child', 'grandchild'].map((name) => Number(readFileSync(join(dir, name), 'utf8')))
      const ready = () => existsSync(join(dir, 'child')) && existsSync(join(dir, 'grandchild'))
      return { command: `"${NODE}" "${slashed(script)}" "${slashed(dir)}"`, pids, ready }
    }
    const allGone = async (pids: number[]) => {
      for (let i = 0; i < 100 && pids.some((pid) => isAlive(pid, nodeHost)); i++)
        await new Promise((done) => setTimeout(done, 50))
      return pids.every((pid) => !isAlive(pid, nodeHost))
    }

    it(`AC8: a timeout ends the tree and returns within 11 s (${process.platform})`, async () => {
      const { command, pids } = setUpHolding()
      const started = Date.now()
      const run = await runTestCommand(command, tmpdir(), { timeoutMs: 1_000 })
      expect(run).toMatchObject({ timedOut: true, exitCode: null, stopped: false })
      expect(Date.now() - started).toBeLessThan(11_000)
      expect(await allGone(pids())).toBe(true)
    }, 30_000)

    it(`AC9: the daemon's stop ends the tree, and the run is marked stopped (${process.platform})`, async () => {
      const { command, pids, ready } = setUpHolding()
      const stop = new AbortController()
      const running = runTestCommand(command, tmpdir(), { timeoutMs: 60_000, signal: stop.signal })
      for (let i = 0; i < 200 && !ready(); i++) await new Promise((done) => setTimeout(done, 50))
      const stoppedAt = Date.now()
      stop.abort()
      const run = await running
      expect(run).toMatchObject({ timedOut: false, stopped: true })
      expect(Date.now() - stoppedAt).toBeLessThan(11_000)
      expect(await allGone(pids())).toBe(true)
    }, 30_000)

    // The code review's blocker: a stop while the temporary home is made must still end the tree.
    it(`AC9: a stop the moment the command is asked for still ends it (${process.platform})`, async () => {
      const stop = new AbortController()
      const started = Date.now()
      const running = runTestCommand('sleep 20; echo finished-on-its-own', tmpdir(), {
        timeoutMs: 60_000,
        signal: stop.signal,
      })
      stop.abort()
      const run = await running
      expect(run).toMatchObject({ stopped: true, timedOut: false })
      expect(run.output).not.toContain('finished-on-its-own')
      expect(Date.now() - started).toBeLessThan(11_000)
    }, 30_000)

    it('does not start a command once the daemon is stopping', async () => {
      const stop = new AbortController()
      stop.abort()
      const run = await runTestCommand('echo ran', tmpdir(), {
        timeoutMs: 10_000,
        signal: stop.signal,
      })
      expect(run).toMatchObject({ exitCode: null, stopped: true })
      expect(run.output).not.toContain('ran')
    })
  })

  describe('environment', () => {
    const saved = { ...process.env }
    afterEach(() => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    })

    const lines = (output: string) => output.split('\n')
    const homeOf = (output: string) => output.trim()

    it.each([
      {
        name: 'an extra variable is passed',
        extra: { BOARD_TESTS_PASSED_AT: 'abc123' },
        seen: 'abc123',
      },
      { name: 'an inherited one is dropped', extra: undefined, seen: '' },
    ])('BOARD_TESTS_PASSED_AT: $name', async ({ extra, seen }) => {
      process.env.BOARD_TESTS_PASSED_AT = 'inherited'
      const run = await runTestCommand('echo "[$BOARD_TESTS_PASSED_AT]"', tmpdir(), {
        timeoutMs: 10_000,
        ...(extra === undefined ? {} : { env: extra }),
      })
      expect(run.output).toBe(`[${seen}]\n`)
    })

    it.each([
      { name: 'a setup command', extra: undefined },
      { name: 'a test command', extra: { BOARD_TESTS_PASSED_AT: 'abc123' } },
    ])('AC1: gives $name CHARTER_SKIP_PLUGINS=1 over an inherited value', async ({ extra }) => {
      process.env.CHARTER_SKIP_PLUGINS = '0'
      const run = await runTestCommand('echo "[$CHARTER_SKIP_PLUGINS]"', tmpdir(), {
        timeoutMs: 10_000,
        ...(extra === undefined ? {} : { env: extra }),
      })
      expect(run.output).toBe('[1]\n')
    })

    it('strips the board variables, keeps the rest and gives a temporary BOARD_HOME', async () => {
      Object.assign(process.env, {
        RUNNER_KEY: 'k',
        DATABASE_URL: 'd',
        PORT: '1',
        BOARD_URL: 'u',
        BOARD_HOME: '/the/real/home',
        AIDP_TEST_KEEP: 'kept',
      })
      const run = await runTestCommand('env', tmpdir(), { timeoutMs: 10_000 })
      const out = lines(run.output)
      for (const name of ['RUNNER_KEY=', 'DATABASE_URL=', 'PORT=', 'BOARD_URL=']) {
        expect(out.some((line) => line.startsWith(name))).toBe(false)
      }
      expect(out).toContain('AIDP_TEST_KEEP=kept')
      const homes = out.filter((line) => line.startsWith('BOARD_HOME='))
      expect(homes).toHaveLength(1)
      const home = homes[0]!.slice('BOARD_HOME='.length)
      expect(basename(home).startsWith('aidp-command-')).toBe(true)
      expect(dirname(home)).toBe(tmpdir())
      expect(home).not.toBe('/the/real/home')
    })

    it("drops npm's PATH entries and variables", async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aidp-npm-'))
      try {
        mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
        const tool = join(dir, 'node_modules', '.bin', 'tsgolint')
        writeFileSync(tool, '#!/bin/sh\nexit 0\n')
        chmodSync(tool, 0o755)
        Object.assign(process.env, {
          npm_lifecycle_event: 'daemon',
          npm_config_probe: 'x',
          INIT_CWD: '/somewhere',
          PATH: `${join(dir, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`,
        })
        const run = await runTestCommand('command -v tsgolint; env', tmpdir(), {
          timeoutMs: 10_000,
        })
        expect(run.output).not.toContain(dir)
        const out = lines(run.output)
        expect(out.some((line) => line.startsWith('npm_') || line.startsWith('INIT_CWD='))).toBe(
          false,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('gives each call its own directory', async () => {
      const [a, b] = await Promise.all([
        runTestCommand('echo $BOARD_HOME', tmpdir(), { timeoutMs: 10_000 }),
        runTestCommand('echo $BOARD_HOME', tmpdir(), { timeoutMs: 10_000 }),
      ])
      expect(homeOf(a.output)).not.toBe(homeOf(b.output))
    })

    it('gives a directory that exists and is writable while the command runs', async () => {
      const run = await runTestCommand('echo x > "$BOARD_HOME/f" && ls "$BOARD_HOME"', tmpdir(), {
        timeoutMs: 10_000,
      })
      expect(run.exitCode).toBe(0)
      expect(run.output).toBe('f\n')
    })

    interface RemovalRow {
      name: string
      command: string
      exitCode: number | null
      timedOut: boolean
    }
    const REMOVAL: RemovalRow[] = [
      { name: 'exit 0', command: 'echo $BOARD_HOME; exit 0', exitCode: 0, timedOut: false },
      { name: 'exit 3', command: 'echo $BOARD_HOME; exit 3', exitCode: 3, timedOut: false },
      { name: 'timeout', command: 'echo $BOARD_HOME; sleep 30', exitCode: null, timedOut: true },
    ]
    it.each(REMOVAL)('removes the directory before resolving: $name', async (row) => {
      const run = await runTestCommand(row.command, tmpdir(), { timeoutMs: 300 })
      expect(existsSync(homeOf(run.output.split('\n')[0] ?? ''))).toBe(false)
      expect(run).toMatchObject({ exitCode: row.exitCode, timedOut: row.timedOut })
    })

    it('resolves when the command removes its own directory', async () => {
      const run = await runTestCommand('rmdir "$BOARD_HOME"; exit 0', tmpdir(), {
        timeoutMs: 10_000,
      })
      expect(run.exitCode).toBe(0)
    })

    it('does not run the command when no temporary directory can be made', async () => {
      const cwd = tmpdir()
      const marker = `marker-${crypto.randomUUID()}`
      // Node reads TMPDIR on macOS and Ubuntu, TEMP and TMP on Windows.
      for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = '/nonexistent/aidp-tmp'
      const run = await runTestCommand(`touch ${marker}`, cwd, { timeoutMs: 10_000 })
      expect(run).toMatchObject({ exitCode: null, timedOut: false, truncated: false })
      expect(run.output).toContain('No temporary BOARD_HOME could be created')
      expect(run.output).toContain('ENOENT')
      expect(existsSync(`${cwd}/${marker}`)).toBe(false)
    })
  })
})
