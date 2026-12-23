import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { missingPrerequisite } from '../../src/test-command.js'
import { scriptProgram } from '../fake/programs.js'

// The lines the runner reads a missing Docker or Chromium from are the ones `./run` really
// prints: charter's Node core for Docker, and `./run check:all` and `./run test:ui` themselves for
// Chromium.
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

/** Runs this Node with `args`: its status, and what it printed, stdout and stderr together. */
const outputOf = (
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; out: string } => {
  const r = spawnSync(process.execPath, args, { env, cwd: ROOT, encoding: 'utf8' })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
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
    const { out } = outputOf(
      ['--input-type=module', '-e', "(await import('charter/core/lib')).needDocker()"],
      withPath([bin, dirname(process.execPath)].join(delimiter)),
    )
    expect(missingPrerequisite(out)).toBe(line)
  })
})

/** An environment in which Playwright finds no browser. */
const withoutChromium = (): NodeJS.ProcessEnv => ({
  ...process.env,
  PLAYWRIGHT_BROWSERS_PATH: temp(),
  // A database server named, so the Docker check does not stop it first; nothing connects.
  TEST_DATABASE_URL: 'postgres://unused@localhost:1/postgres',
})

describe("./run check:all's Chromium output", () => {
  it('names Chromium when the browsers path is empty', () => {
    const { out } = outputOf([join(ROOT, 'run'), 'check:all'], withoutChromium())
    expect(missingPrerequisite(out)).toBe('Chromium cannot start.')
  })
})

describe("./run test:ui's Chromium output", () => {
  it('names Chromium and the fix, and starts no journey', () => {
    const { status, out } = outputOf([join(ROOT, 'run'), 'test:ui'], withoutChromium())
    expect(status).not.toBe(0)
    expect(missingPrerequisite(out)).toBe('Chromium cannot start.')
    expect(out).toContain('npx playwright install chromium')
    expect(out).not.toContain('browserType.launch')
    expect(out).not.toContain('The browser journeys against the whole product')
  })
})
