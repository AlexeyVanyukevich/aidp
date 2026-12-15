import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { missingPrerequisite } from '../../src/test-command.js'
import { scriptProgram } from '../fake/programs.js'

// The lines the runner reads a missing Docker or Chromium from are the ones `./run` really
// prints: charter's Node core for Docker, and `./run check:all` itself for Chromium.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'aidp-prerequisite-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** This environment with PATH replaced, whatever the variable's case (Windows spells it Path). */
const withPath = (path: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env))
    if (key.toUpperCase() !== 'PATH') env[key] = value
  env.PATH = path
  return env
}

/** Runs this Node with `args` and returns what it printed, stdout and stderr together. */
const outputOf = (args: string[], env: NodeJS.ProcessEnv): string => {
  const r = spawnSync(process.execPath, args, { env, cwd: ROOT, encoding: 'utf8' })
  return `${r.stdout}${r.stderr}`
}

interface DockerRow {
  name: string
  stubDocker: boolean
  line: string
}
const DOCKER_ROWS: DockerRow[] = [
  { name: 'no docker on PATH', stubDocker: false, line: 'Docker is not installed.' },
  {
    name: 'a docker whose info exits 1',
    stubDocker: true,
    line: 'Docker is installed but not running.',
  },
]

describe("charter's needDocker output", () => {
  it.each(DOCKER_ROWS)('$name', ({ stubDocker, line }) => {
    const bin = temp()
    if (stubDocker) scriptProgram(bin, 'docker', 'process.exit(1)\n')
    const out = outputOf(
      ['--input-type=module', '-e', "(await import('charter/core/lib')).needDocker()"],
      withPath([bin, dirname(process.execPath)].join(delimiter)),
    )
    expect(missingPrerequisite(out)).toBe(line)
  })
})

describe("./run check:all's Chromium output", () => {
  it('names Chromium when the browsers path is empty', () => {
    const out = outputOf([join(ROOT, 'run'), 'check:all'], {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: temp(),
      // A database server named, so the Docker check does not stop it first; nothing connects.
      TEST_DATABASE_URL: 'postgres://unused@localhost:1/postgres',
    })
    expect(missingPrerequisite(out)).toBe('Chromium cannot start.')
  })
})
