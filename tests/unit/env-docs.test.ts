import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8')

const MOVED = [
  'TEST_TIMEOUT_MS',
  'CONTEXT_CEILING_TOKENS',
  'BOARD_PROJECT_KEY',
  'CLAUDE_ALLOW_UNTESTED',
  'RESUME_AT_RESET',
]

/** The settings table of the README: its lead-in and its rows. */
function table(): { above: string; rows: string[] } {
  const text = read('README.md')
  const first = text.indexOf('| Setting')
  const lines = text.slice(first).split('\n')
  const rows = lines.slice(
    0,
    lines.findIndex((line) => !line.startsWith('|')),
  )
  return { above: text.slice(Math.max(0, first - 700), first), rows }
}

describe('.env.example and the README (AC21)', () => {
  const example = read('.env.example')
  it('has a blank SECRETS_KEY', () => {
    expect(example).toMatch(/^SECRETS_KEY=$/m)
  })
  it.each(['RESUME_AT_RESET', 'BOARD_PROJECT_KEY', 'CLAUDE_ALLOW_UNTESTED'])(
    'no longer names %s',
    (name) => {
      expect(example).not.toContain(name)
    },
  )
  it('keeps GIT_CLONE_BASE in the README table and drops five rows', () => {
    const { rows } = table()
    expect(rows.some((row) => row.includes('`GIT_CLONE_BASE`'))).toBe(true)
    for (const name of [
      'SWEEP_MS',
      'PAUSE_GRACE_MS',
      'STOP_GRACE_MS',
      'MARKER_POLL_MS',
      'BOARD_PROJECT_KEY',
    ])
      expect(rows.some((row) => row.includes(`\`${name}\``))).toBe(false)
  })
  it('no longer says the table lists the timings', () => {
    // The prose wraps, so the phrase can span a line end.
    expect(table().above.replace(/\s+/g, ' ')).not.toContain('govern pauses and blocks')
  })
})

describe('BOARD_CLAUDE_TOKEN belongs to a hosted runner (AC21)', () => {
  it.each(['.env.example', 'README.md'])('%s names it only on lines that say hosted', (file) => {
    const lines = read(file)
      .split('\n')
      .filter((line) => line.includes('BOARD_CLAUDE_TOKEN'))
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) expect(line).toContain('hosted')
  })
  it('is named in the server not at all and in the runner only by the daemon', () => {
    const named = (dir: string) =>
      files(join(ROOT, dir))
        .filter((file) => /\.(ts|tsx)$/.test(file))
        .filter((file) => readFileSync(file, 'utf8').includes('BOARD_CLAUDE_TOKEN'))
        .map((file) => relative(ROOT, file).split('\\').join('/'))
    expect(named('server/src')).toEqual([])
    expect(named('runner/src')).toEqual(['runner/src/daemon.ts'])
  })
})

/** The test files that assert a moved variable is absent, ignored or noticed (AC25). */
const ALLOWED = [
  'runner/tests/unit/config.test.ts',
  'server/tests/unit/config.test.ts',
  'tests/unit/run-scenarios.test.ts',
  'tests/unit/env-docs.test.ts',
  'runner/tests/unit/claude-version.test.ts',
  'runner/tests/unit/run-steps.test.ts',
  'runner/tests/integration/process.test.ts',
  'runner/tests/integration/start-check.test.ts',
]

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

describe('the test directories (AC25)', () => {
  it('name a moved variable only in the files that assert it is gone', () => {
    const found = ['runner/tests', 'server/tests', 'tests']
      .flatMap((dir) => files(join(ROOT, dir)))
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .filter((file) => {
        const text = readFileSync(file, 'utf8')
        return MOVED.some((name) => text.includes(name))
      })
      .map((file) => relative(ROOT, file).split('\\').join('/'))
      .sort()
    expect(found.filter((file) => !ALLOWED.includes(file))).toEqual([])
  })
})
