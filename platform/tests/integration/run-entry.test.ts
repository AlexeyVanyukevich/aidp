// The `run` entry as each shell starts it, from the checkout's root. Each start runs a real Node
// with the installed charter, and no scenario but the usage list and an unknown one.
import { spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { copyFileSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')
const RUN = join(ROOT, 'run')
const windows = process.platform === 'win32'

/** This environment less the keys named, in any spelling: vitest's workers on Windows capitalise them. */
function without(...keys: string[]): NodeJS.ProcessEnv {
  const drop = keys.map((key) => key.toUpperCase())
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !drop.includes(key.toUpperCase())),
  )
}

function start(file: string, args: string[], options: SpawnSyncOptions = {}) {
  const result = spawnSync(file, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    ...options,
  })
  return { status: result.status, out: `${result.stdout ?? ''}`, err: `${result.stderr ?? ''}` }
}

interface Way {
  name: string
  file: string
  args: (scenario: string[]) => string[]
  env?: NodeJS.ProcessEnv
  /** Whether this OS starts it so; every OS when absent. */
  when?: boolean
}

const WAYS: Way[] = [
  { name: 'node run', file: process.execPath, args: (s) => ['run', ...s] },
  { name: './run', file: './run', args: (s) => s, when: !windows },
  {
    name: 'cmd: run, as the owner runs it (NoDefaultCurrentDirectoryInExePath unset)',
    file: 'cmd.exe',
    args: (s) => ['/d', '/c', ['run', ...s].join(' ')],
    env: without('NoDefaultCurrentDirectoryInExePath'),
    when: windows,
  },
  {
    name: 'cmd: .\\run',
    file: 'cmd.exe',
    args: (s) => ['/d', '/c', ['.\\run', ...s].join(' ')],
    when: windows,
  },
  {
    name: 'PowerShell: ./run',
    file: 'powershell.exe',
    args: (s) => ['-NoProfile', '-NonInteractive', '-Command', ['./run', ...s].join(' ')],
    when: windows,
  },
  {
    name: 'PowerShell: .\\run',
    file: 'powershell.exe',
    args: (s) => ['-NoProfile', '-NonInteractive', '-Command', ['.\\run', ...s].join(' ')],
    when: windows,
  },
]

describe.each(WAYS.filter((way) => way.when ?? true))('$name', ({ file, args, env }) => {
  it('lists the scenarios and gives 0', () => {
    const { status, out } = start(file, args([]), env === undefined ? {} : { env })
    expect(out).toContain('./run <scenario>')
    expect(out).toContain('check:all')
    expect(status).toBe(0)
  })

  it('stops an unknown scenario with 1 and the message', () => {
    const { status, err } = start(file, args(['nope']), env === undefined ? {} : { env })
    expect(err).toContain('Unknown scenario: nope')
    expect(err).toContain('Run ./run with no arguments to see the list.')
    expect(status).toBe(1)
  })
})

describe("the entry's working directory", () => {
  it.runIf(windows)("is the checkout's real path when started from a lower-case drive", () => {
    const lower = `${ROOT.slice(0, 1).toLowerCase()}${ROOT.slice(1)}`
    const { status, out } = start(process.execPath, [join(lower, 'run')], {
      cwd: lower,
      env: { ...process.env, AIDP_RUN_PRINT_CWD: '1' },
    })
    expect(status).toBe(0)
    expect(out.trim()).toBe(realpathSync.native(ROOT))
    expect(out.trim().slice(0, 1)).toBe(out.trim().slice(0, 1).toUpperCase())
  })

  it.runIf(!windows)("is the checkout's real path when started through a link", () => {
    const link = join(mkdtempSync(join(tmpdir(), 'run-link-')), 'checkout')
    symlinkSync(ROOT, link)
    const { status, out } = start(process.execPath, [join(link, 'run')], {
      cwd: link,
      env: { ...process.env, AIDP_RUN_PRINT_CWD: '1' },
    })
    expect(status).toBe(0)
    expect(out.trim()).toBe(realpathSync.native(ROOT))
  })
})

describe('the bootstrap, in a checkout with nothing installed', () => {
  /** A copy of the entry alone, with npm's script at `npm`, and a token so gh is never asked. */
  function bare(npm: string) {
    const dir = mkdtempSync(join(tmpdir(), 'run-bare-'))
    copyFileSync(RUN, join(dir, 'run'))
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n')
    const env = { ...without('npm_execpath', 'GITHUB_TOKEN'), npm_execpath: npm, GITHUB_TOKEN: 'x' }
    return start(process.execPath, [join(dir, 'run')], { cwd: dir, env })
  }

  it("stops with a line, not a stack trace, when npm's script is missing", () => {
    const missing = join(tmpdir(), 'no-such-npm', 'npm-cli.js')
    const { status, err } = bare(missing)
    expect(err).toContain(`✗ npm's npm-cli.js was not found at ${missing}.`)
    expect(err).toContain('Install Node with its npm, or start ./run from an npm script.')
    expect(err).not.toMatch(/^\s+at /m)
    expect(status).toBe(1)
  })

  it('stops with a line, not a stack trace, when the install leaves no core', () => {
    const dir = mkdtempSync(join(tmpdir(), 'npm-stand-in-'))
    const npm = join(dir, 'npm-cli.js')
    writeFileSync(npm, 'process.exit(0)\n')
    const { status, err } = bare(npm)
    expect(err).toContain('✗ The install left no node_modules/charter/core/lib.mjs.')
    expect(err).toContain(
      'Check that package.json names charter 3.7.0 or later, then run this again.',
    )
    expect(err).not.toMatch(/^\s+at /m)
    expect(status).toBe(1)
  })
})
