// How a test starts a fake program as the runner starts the real one: by its path, with no shell.
// Off Windows a fake is a `#!/bin/sh` file that execs its program. On Windows, where the runner
// takes only an .exe for CLAUDE_BIN and GH_BIN, it is a copy of the launcher (launcher.cs) named
// after the program, beside a `.target` file naming what it starts. A stand-in a test writes is
// JavaScript (scriptProgram), never a shell script, so no shell re-reads its arguments.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const WINDOWS = process.platform === 'win32'
const SOURCE = join(dirname(fileURLToPath(import.meta.url)), 'launcher.cs')

/** .NET Framework's compiler, in every Windows 10 and 11 install; the 32-bit one on 32-bit Windows. */
function compiler(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows'
  for (const framework of ['Framework64', 'Framework']) {
    const csc = join(root, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe')
    if (existsSync(csc)) return csc
  }
  throw new Error(`No .NET Framework csc.exe under ${join(root, 'Microsoft.NET')}`)
}

/**
 * The launcher, compiled once per change to its source into `<cacheRoot>/aidp-fake-launcher-<hash>`.
 * It is compiled under a name of its own and renamed into place, so an interrupted compile never
 * leaves a broken launcher.exe for a later run to trust.
 */
export function buildLauncher(options: { cacheRoot?: string } = {}): string {
  const source = readFileSync(SOURCE)
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12)
  const dir = join(options.cacheRoot ?? tmpdir(), `aidp-fake-launcher-${hash}`)
  const exe = join(dir, 'launcher.exe')
  if (existsSync(exe)) return exe
  mkdirSync(dir, { recursive: true })
  const partial = join(dir, `building-${process.pid}-${Date.now()}.exe`)
  try {
    execFileSync(
      compiler(process.env),
      ['/nologo', '/target:exe', '/optimize+', `/out:${partial}`, SOURCE],
      { stdio: 'pipe', windowsHide: true },
    )
    renameSync(partial, exe)
  } catch (error) {
    rmSync(partial, { force: true })
    // Another worker may have put its build in place first.
    if (!existsSync(exe)) throw error
  }
  return exe
}

/** The launcher the suite's global setup built, or one built now. */
const launcher = () => process.env.AIDP_FAKE_LAUNCHER || buildLauncher()

const shQuote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

/**
 * A program named `name` in `dir` that starts `program` with `args` and then its own arguments,
 * and returns the path to give the runner.
 */
export function fakeProgram(dir: string, name: string, program: string, args: string[]): string {
  if ([program, ...args].some((word) => word.includes('\n')))
    throw new Error('A fake program’s target cannot hold a line break')
  if (WINDOWS) {
    const exe = join(dir, `${name}.exe`)
    copyFileSync(launcher(), exe)
    writeFileSync(join(dir, `${name}.target`), `${[program, ...args].join('\n')}\n`)
    return exe
  }
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\nexec ${[program, ...args].map(shQuote).join(' ')} "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

/** A program that runs `script` with this Node, a `.ts` script under tsx's loader. */
export function nodeProgram(dir: string, name: string, script: string, ...args: string[]): string {
  // Resolved here, never at load: vitest's global setup cannot resolve it.
  const loader = script.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : []
  return fakeProgram(dir, name, process.execPath, [...loader, script, ...args])
}

/** A stand-in a test writes: `source`, a JavaScript module, run by this Node on every OS. */
export function scriptProgram(dir: string, name: string, source: string): string {
  const script = join(dir, `${name}.mjs`)
  writeFileSync(script, source)
  return nodeProgram(dir, name, script)
}

const FAKES = dirname(fileURLToPath(import.meta.url))
let windowsFakes: string | undefined
const made = new Map<string, string>()

/** The committed fake off Windows; on Windows its .exe, made once per worker. */
function fake(name: 'claude' | 'gh'): string {
  if (!WINDOWS) return join(FAKES, `fake-${name}`)
  const known = made.get(name)
  if (known !== undefined) return known
  windowsFakes ??= mkdtempSync(join(tmpdir(), 'aidp-fakes-'))
  const program = nodeProgram(windowsFakes, name, join(FAKES, `fake-${name}.ts`))
  made.set(name, program)
  return program
}

/** The fake Claude Code to give the runner as CLAUDE_BIN, named so its leftover check finds it. */
export const fakeClaude = () => fake('claude')

/** The fake `gh` to give the runner as GH_BIN. */
export const fakeGh = () => fake('gh')

/** A path as a shell command reads it: with `/` on Windows, where Git Bash runs the command. */
export const shellPath = (path: string) => (WINDOWS ? path.replaceAll('\\', '/') : path)
