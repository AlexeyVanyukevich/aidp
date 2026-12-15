import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { checkTestCommand } from '../../src/command-check.js'
import { scriptProgram } from '../fake/programs.js'

interface Row {
  name: string
  command: string
  /** The root package.json's scripts; null when the file is missing. */
  scripts: Record<string, string> | null
  /** Files made executable in the worktree. */
  executables?: string[]
  /** The message the check gives; null when the command passes. */
  message: string | null
}

const NO_COMMAND = (word: string) => `No command \`${word}\` resolves in the worktree.`
const NO_SCRIPT = (name: string) => `package.json has no script \`${name}\`.`

const ROWS: Row[] = [
  {
    name: 'npm test, no package.json',
    command: 'npm test',
    scripts: null,
    message: NO_SCRIPT('test'),
  },
  {
    name: 'npm test, scripts lack test',
    command: 'npm test',
    scripts: { build: 'x' },
    message: NO_SCRIPT('test'),
  },
  { name: 'npm t, no test script', command: 'npm t', scripts: {}, message: NO_SCRIPT('test') },
  {
    name: 'npm run check, no check script',
    command: 'npm run check',
    scripts: {},
    message: NO_SCRIPT('check'),
  },
  {
    name: 'npm run-script check, no check script',
    command: 'npm run-script check',
    scripts: {},
    message: NO_SCRIPT('check'),
  },
  {
    name: 'npm run check; echo done, no check script',
    command: 'npm run check; echo done',
    scripts: {},
    message: NO_SCRIPT('check'),
  },
  {
    name: 'npm test;echo x, no test script',
    command: 'npm test;echo x',
    scripts: {},
    message: NO_SCRIPT('test'),
  },
  {
    name: 'a script that does not exist',
    command: './nothing-here',
    scripts: {},
    message: NO_COMMAND('./nothing-here'),
  },
  {
    name: 'npm test with a test script',
    command: 'npm test',
    scripts: { test: 'x' },
    message: null,
  },
  {
    name: 'npm run --workspace',
    command: 'npm run --workspace server test',
    scripts: {},
    message: null,
  },
  { name: 'npm test --workspaces', command: 'npm test --workspaces', scripts: {}, message: null },
  {
    name: 'npm run check --prefix web',
    command: 'npm run check --prefix web',
    scripts: {},
    message: null,
  },
  { name: 'npm run with a quoted script', command: 'npm run "check"', scripts: {}, message: null },
  {
    name: 'an executable ./check',
    command: './check',
    scripts: {},
    executables: ['check'],
    message: null,
  },
  {
    name: 'an executable ./check before &&',
    command: './check&&echo done',
    scripts: {},
    executables: ['check'],
    message: null,
  },
  {
    name: 'a missing ./check before &&',
    command: './check&&echo done',
    scripts: {},
    message: NO_COMMAND('./check'),
  },
  { name: 'true;npm test', command: 'true;npm test', scripts: {}, message: null },
  { name: 'sh -c with quotes', command: "sh -c 'exit 1'", scripts: {}, message: null },
  { name: 'a leading assignment', command: 'CI=1 npm test', scripts: {}, message: null },
  { name: 'a subshell', command: '(cd x && true)', scripts: {}, message: null },
  {
    name: 'an assignment with expansion',
    command: 'PLAYWRIGHT_BROWSERS_PATH=$(mktemp -d) ./run check:all',
    scripts: {},
    message: null,
  },
  { name: 'a reserved word', command: 'if true; then true; fi', scripts: {}, message: null },
  { name: 'a quoted first word', command: '"nothing" x', scripts: {}, message: null },
]

describe('checkTestCommand', () => {
  it.each(ROWS)('$name', async ({ command, scripts, executables, message }) => {
    const dir = mkdtempSync(join(tmpdir(), 'aidp-check-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    if (scripts !== null) writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts }))
    for (const file of executables ?? []) {
      writeFileSync(join(dir, file), '#!/bin/sh\nexit 0\n')
      chmodSync(join(dir, file), 0o755)
    }
    const marker = join(dir, 'ran')
    const result = await checkTestCommand(command, dir, { ...process.env })
    expect(result?.message ?? null).toBe(message)
    // The check only asks `command -v`: nothing the command names runs.
    expect(await import('node:fs').then((fs) => fs.existsSync(marker))).toBe(false)
  })

  it('never runs a word that holds shell syntax', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidp-check-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const marker = join(dir, 'ran')
    writeFileSync(join(dir, 'npm'), `#!/bin/sh\ntouch ${marker}\n`)
    chmodSync(join(dir, 'npm'), 0o755)
    await checkTestCommand('true;./npm', dir, { ...process.env })
    await checkTestCommand('./nothing&&./npm', dir, { ...process.env })
    expect(await import('node:fs').then((fs) => fs.existsSync(marker))).toBe(false)
  })
})

// The check asks `command -v` in the shell the runner runs project commands in: Git for Windows'
// bash on Windows, whose `sh` is not on PATH in a default install. A shell that cannot start
// leaves the check unable to tell, and a check that cannot tell lets the command through.
describe('the shell checkTestCommand asks in', () => {
  it('is the one it is given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidp-check-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }))
    // A shell that finds nothing: `npm` then does not resolve, which only this shell can say.
    const none = scriptProgram(dir, 'no-commands', 'process.exit(1)\n')
    const result = await checkTestCommand('npm test', dir, { ...process.env }, none)
    expect(result?.message).toBe(NO_COMMAND('npm'))
  })

  it('lets the command through when the shell cannot start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidp-check-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const missing = join(dir, 'no-such-shell')
    // Not npm, so only the shell's answer is at stake.
    expect(
      await checkTestCommand('nothing-here --all', dir, { ...process.env }, missing),
    ).toBeNull()
  })
})
