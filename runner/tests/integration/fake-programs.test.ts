// A fake program as the runner starts the real one: by its path, with no shell. On Windows that
// path is an .exe, the launcher, which hands its command line to Node as it was given.
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeProcess, endTree, nodeHost, resolveExecutable } from '@board/platform'
import { describe, expect, it } from 'vitest'
import { buildLauncher, nodeProgram, scriptProgram } from '../fake/programs.js'

const WINDOWS = process.platform === 'win32'

/** Writes the arguments it was given, as JSON, to `$OUT`. */
const ECHO_ARGS = `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.OUT, JSON.stringify(process.argv.slice(2)))
`

const fresh = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

function run(program: string, args: string[], input?: string) {
  const out = join(fresh('fake-out-'), 'out.txt')
  const result = spawnSync(program, args, {
    env: { ...process.env, OUT: out },
    windowsHide: true,
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
  })
  return { status: result.status, error: result.error, out: () => readFileSync(out, 'utf8') }
}

interface ArgsRow {
  name: string
  args: string[]
}
const ARGS: ArgsRow[] = [
  { name: 'plain words', args: ['a', 'b'] },
  { name: 'spaces', args: ['two words', ' lead', 'trail '] },
  { name: 'double quotes', args: ['say "hi"', '"', '""'] },
  { name: 'backslashes', args: ['C:\\dir\\', 'a\\\\', 'end\\"q'] },
  { name: 'empty arguments', args: ['', 'x', ''] },
  { name: 'non-ASCII', args: ['ünï', 'данные', '日本'] },
  { name: "cmd's variables", args: ['%PATH%', '%%'] },
  { name: "cmd's operators", args: ['^&|<>', 'a&b', '(x)'] },
  {
    name: "a shell's quoting, globs and expansions",
    args: ["it's", '*.txt', '{a,b}', '~', '$HOME', '`ls`'],
  },
]

describe('a fake program', () => {
  it.each(ARGS)('gets its arguments as given: $name', ({ args }) => {
    const program = scriptProgram(fresh('fake-'), 'echo', ECHO_ARGS)
    const result = run(program, args)
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(JSON.parse(result.out())).toEqual(args)
  })

  it('exits with its script’s code', () => {
    const program = scriptProgram(fresh('fake-'), 'exits', 'process.exit(3)\n')
    expect(run(program, []).status).toBe(3)
  })

  it('reads its stdin whole, to its end', () => {
    const program = scriptProgram(
      fresh('fake-'),
      'reads',
      `import { readFileSync, writeFileSync } from 'node:fs'
writeFileSync(process.env.OUT, readFileSync(0, 'utf8'))
`,
    )
    const result = run(program, [], 'hello\nworld\n')
    expect(result.status).toBe(0)
    expect(result.out()).toBe('hello\nworld\n')
  })

  it('runs a TypeScript script under tsx', () => {
    const dir = fresh('fake-')
    const script = join(dir, 'typed.ts')
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs'
const answer: number = 42
writeFileSync(process.env.OUT as string, String(answer))
`,
    )
    const result = run(nodeProgram(dir, 'typed', script), [])
    expect(result.status).toBe(0)
    expect(result.out()).toBe('42')
  })

  it('is ended whole by endTree, with the child it started', async () => {
    const dir = fresh('fake-')
    const out = join(dir, 'pids.json')
    const program = scriptProgram(
      dir,
      'parent',
      `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
writeFileSync(process.env.OUT, JSON.stringify({ self: process.pid, child: child.pid }))
setTimeout(() => {}, 60000)
`,
    )
    // As the runner starts Claude Code: a group of its own off Windows, hidden on it.
    const started = spawn(program, [], {
      env: { ...process.env, OUT: out },
      detached: !WINDOWS,
      windowsHide: true,
      stdio: 'ignore',
    })
    const deadline = Date.now() + 20_000
    while (!existsSync(out) && Date.now() < deadline)
      await new Promise((done) => setTimeout(done, 100))
    const { self, child } = JSON.parse(readFileSync(out, 'utf8')) as { self: number; child: number }
    // On Windows the launcher, Node and the child; elsewhere the wrapper has become Node.
    const pids = [...new Set([started.pid!, self, child])]
    expect(pids).toHaveLength(WINDOWS ? 3 : 2)
    await endTree(started.pid!, { platform: process.platform, host: nodeHost, graceMs: 1_000 })
    const gone = () =>
      pids.every(
        (pid) => describeProcess(pid, { platform: process.platform, host: nodeHost }) === null,
      )
    const until = Date.now() + 10_000
    while (!gone() && Date.now() < until) await new Promise((done) => setTimeout(done, 250))
    expect(gone()).toBe(true)
  })
})

describe.runIf(WINDOWS)('a fake program on Windows', () => {
  it('is an .exe that the runner takes as CLAUDE_BIN', () => {
    const program = scriptProgram(fresh('fake-'), 'claude', ECHO_ARGS)
    expect(program.endsWith('\\claude.exe')).toBe(true)
    expect(resolveExecutable('CLAUDE_BIN', program, { platform: 'win32', env: process.env })).toBe(
      program,
    )
  })

  it('builds the launcher once, leaving nothing beside it', () => {
    const cacheRoot = fresh('launcher-cache-')
    const first = buildLauncher({ cacheRoot })
    const built = statSync(first).mtimeMs
    const second = buildLauncher({ cacheRoot })
    expect(second).toBe(first)
    expect(statSync(second).mtimeMs).toBe(built)
    const dir = join(first, '..')
    expect(readdirSync(dir)).toEqual(['launcher.exe'])
  })
})
