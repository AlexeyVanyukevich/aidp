// What each file of the container suite makes its runs with: the real engine, the suite's images
// and label, and a clone, run directory and linked checkout of the run's own.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inject } from 'vitest'
import { dockerEngine } from '../../../src/container/engine.js'
import { RunContainer, type RunContainerOptions } from '../../../src/container/run-container.js'
import { LINKED_FILE } from '../../../src/linked.js'
import { prepareContainerRunDir } from '../../../src/phases/run-dir.js'
import { SUITE_LABEL, type Suite } from './setup.js'

export const engine = dockerEngine()
export const suite = inject('containers')

/** The suite's images and label; only a test that runs may ask. */
export function images(): Suite {
  if (suite === null) throw new Error('the container suite is skipped')
  return suite
}

/** `docker` to its end, its output; throws with its error when it fails. */
export async function docker(...args: string[]): Promise<string> {
  const result = await engine.run(args, { timeoutMs: 600_000 })
  if (result.code !== 0) throw new Error(`docker ${args.join(' ')} failed:\n${result.stderr}`)
  return result.stdout.trim()
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

export interface SuiteRun {
  box: RunContainer
  /** A second runner's view of the same run, as after a restart. */
  again: () => RunContainer
  id: string
  worktree: string
  runDir: string
  linked: string
}

const homes: string[] = []
const boxes: RunContainer[] = []

/** A run of its own, on the suite's stand-in image unless `overrides` say otherwise. */
export function suiteRun(overrides: Partial<RunContainerOptions> = {}): SuiteRun {
  const { id: label, defaultTag, standInTag } = images()
  // Short: a run's socket is under it, and a socket's path has a limit.
  const home = mkdtempSync(join(tmpdir(), 'cs-'))
  homes.push(home)
  const id = randomUUID()
  const worktree = join(home, 'worktrees', id)
  const runDir = join(home, 'runs', id)
  const linked = join(home, 'worktrees', `${id}-linked`, 'KIT')
  for (const dir of [worktree, runDir, linked]) mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', worktree])
  writeFileSync(join(worktree, 'readme.txt'), 'a clone\n')
  git(worktree, 'config', 'core.autocrlf', 'false')
  git(worktree, 'add', '.')
  git(worktree, '-c', 'user.name=Host', '-c', 'user.email=host@example.com', 'commit', '-qm', 'one')
  writeFileSync(join(linked, 'note.txt'), 'read only\n')
  prepareContainerRunDir(runDir)
  writeFileSync(
    join(runDir, LINKED_FILE),
    JSON.stringify([{ key: 'KIT', repo_path: linked, path: linked }]),
  )
  const { getuid, getgid } = process
  const options: RunContainerOptions = {
    engine,
    home,
    runId: id,
    worktree,
    runDir,
    linked: () => [{ key: 'KIT', path: linked }],
    isolation: { run_image: standInTag, container_env: [] },
    boardUrl: 'http://127.0.0.1:1',
    env: { BOARD_CLAUDE_TOKEN: 'suite-token' },
    identity: () => Promise.resolve({ name: 'Owner', email: 'owner@example.com' }),
    ...(process.platform === 'linux' && getuid !== undefined && getgid !== undefined
      ? { user: { uid: getuid(), gid: getgid() } }
      : {}),
    images: { tag: defaultTag, labels: { [SUITE_LABEL]: label } },
    labels: { [SUITE_LABEL]: label },
    ...overrides,
  }
  const box = new RunContainer(options)
  const again = () => {
    const later = new RunContainer(options)
    boxes.push(later)
    return later
  }
  boxes.push(box)
  return { box, again, id, worktree, runDir, linked }
}

/** Removes every run a file made, its container and storage first. */
export async function cleanUp(): Promise<void> {
  for (const box of boxes.splice(0)) await box.remove()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
}

/** A process of the run's container, to its end: its exit code and everything it printed. */
export async function inBox(
  box: RunContainer,
  script: string,
  env: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
  const child = await box.spawn(['sh', '-c', script], env)
  child.stdin.end()
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
  const code = await new Promise<number>((resolve) =>
    child.on('close', (exit) => resolve(exit ?? 1)),
  )
  return { code, output }
}
