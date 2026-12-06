import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { missingPrerequisite } from '../../src/test-command.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const LIB = join(ROOT, 'node_modules/charter/core/lib.sh')
const BASH = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim()

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'aidp-prerequisite-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Runs a bash script and returns what it printed, stdout and stderr together. */
const outputOf = (script: string, env: NodeJS.ProcessEnv, cwd = ROOT): string => {
  const r = spawnSync(BASH, ['-c', script], { env, cwd, encoding: 'utf8' })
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

describe("charter's need_docker output", () => {
  it.each(DOCKER_ROWS)('$name', ({ stubDocker, line }) => {
    const bin = temp()
    if (stubDocker) {
      writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n')
      chmodSync(join(bin, 'docker'), 0o755)
    }
    const path = `${bin}:${dirname(BASH)}:/usr/bin:/bin`
    const out = outputOf(`source "${LIB}"; need_docker`, { PATH: path, HOME: bin })
    expect(missingPrerequisite(out)).toBe(line)
  })
})

describe("the run script's need_chromium output", () => {
  it('names Chromium when the browsers path is empty', () => {
    const empty = temp()
    const out = outputOf(`source "${LIB}"; source ./run; need_chromium`, {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: empty,
    })
    expect(missingPrerequisite(out)).toBe('Chromium cannot start.')
  })
})
