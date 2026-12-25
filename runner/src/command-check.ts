import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunContainer } from './container/run-container.js'

/** What the static check found: the command cannot exist in the worktree. */
export interface MissingCommand {
  message: string
}

export type CheckTestCommand = (
  command: string,
  worktree: string,
  env: NodeJS.ProcessEnv,
  /** The shell project commands run in: `sh`, or Git for Windows' bash on Windows. */
  shell?: string,
  /** An isolated run's container, where its commands run. */
  box?: RunContainer,
) => Promise<MissingCommand | null>

const RESERVED = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'case',
  'esac',
  'for',
  'while',
  'until',
  'do',
  'done',
  'in',
  'function',
  'select',
  'time',
  '[[',
  ']]',
  '{',
  '}',
  '!',
])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const QUOTING = /['"$`\\]/
const OPERATORS = /[;&|<>]/
const WORKSPACE_FLAGS = new Set(['--workspaces', '-ws', '--workspace', '-w', '--prefix', '-C'])

/** A word cut at the first shell operator, so `./check&&echo` is `./check`. */
const cut = (word: string): string => word.split(OPERATORS)[0] ?? ''

/**
 * True when `command -v`, in the shell project commands run in, finds the word. The word is an
 * argument, never part of the script. A shell that cannot start cannot tell, and then the word
 * counts as found: the check never blocks a run it could not judge.
 */
function resolves(
  word: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  shell: string,
  box?: RunContainer,
): Promise<boolean> {
  const script = ['-c', 'command -v -- "$1"', 'sh', word]
  if (box !== undefined)
    return box.spawn(['sh', ...script], box.commandEnv()).then(
      (child) =>
        new Promise<boolean>((resolve) => {
          child.stdin.end()
          child.stdout.resume()
          child.stderr.resume()
          child.on('error', () => resolve(true))
          child.on('close', (code) => resolve(code === 0))
        }),
    )
  return new Promise((resolve) => {
    const child = spawn(shell, script, {
      cwd,
      env,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', () => resolve(true))
    child.on('close', (code) => resolve(code === 0))
  })
}

async function hasScript(worktree: string, name: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(worktree, 'package.json'), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || !('scripts' in parsed)) return false
    const scripts = parsed.scripts
    return typeof scripts === 'object' && scripts !== null && Object.hasOwn(scripts, name)
  } catch {
    return false
  }
}

/** The script an `npm` command names, or null when the command is not one the check reads. */
function npmScript(words: string[]): string | null {
  const second = cut(words[1] ?? '')
  if (second === 'test' || second === 't') return 'test'
  if (second !== 'run' && second !== 'run-script') return null
  const third = words[2]
  if (third === undefined || third.startsWith('-')) return null
  const name = cut(third)
  return name === '' ? null : name
}

/**
 * A command's first word as the check reads it, cut at the first shell operator; null when its
 * shape is one the check cannot read as a program name.
 */
function programWord(command: string): string | null {
  const first = command.trim().split(/\s+/)[0] ?? ''
  if (first === '') return null
  if (ASSIGNMENT.test(first) || /^[({!]/.test(first) || RESERVED.has(first) || QUOTING.test(first))
    return null
  const word = cut(first)
  return word === '' || RESERVED.has(word) ? null : word
}

/**
 * The program a command of a Start task names that the machine lacks, or null. A word holding
 * `/`, such as `./gradlew`, names a file the scaffold has yet to write, so it passes.
 */
export async function missingProgram(
  command: string,
  worktree: string,
  env: NodeJS.ProcessEnv,
  shell: string,
  box?: RunContainer,
): Promise<string | null> {
  const word = programWord(command)
  if (word === null || word.includes('/')) return null
  return (await resolves(word, worktree, env, shell, box)) ? null : word
}

/**
 * Whether the run's test command can exist in the worktree, decided without running it: its
 * first word must resolve with `command -v`, and an `npm test` or `npm run <name>` must name a
 * script of the worktree's package.json. A command whose shape the check cannot read passes.
 */
export const checkTestCommand: CheckTestCommand = async (
  command,
  worktree,
  env,
  shell = 'sh',
  box,
) => {
  const words = command.trim().split(/\s+/)
  const word = programWord(command)
  if (word === null) return null
  if (!(await resolves(word, worktree, env, shell, box)))
    return { message: `No command \`${word}\` resolves in the worktree.` }
  if (word !== 'npm') return null
  if (words.some((w) => QUOTING.test(w))) return null
  if (
    words.some(
      (w) => WORKSPACE_FLAGS.has(w) || w.startsWith('--workspace=') || w.startsWith('--prefix='),
    )
  )
    return null
  const script = npmScript(words)
  if (script === null) return null
  return (await hasScript(worktree, script))
    ? null
    : { message: `package.json has no script \`${script}\`.` }
}
