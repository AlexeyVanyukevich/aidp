import { createHash } from 'node:crypto'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RUNNER_DIR, runnerCode } from '../../src/fingerprint.js'

/** A checkout's two parts that count: `runner/` and, beside it, `platform/`. Returns the runner. */
function copy(): string {
  const checkout = mkdtempSync(join(tmpdir(), 'fp-'))
  const dir = join(checkout, 'runner')
  mkdirSync(join(dir, 'src', 'sub'), { recursive: true })
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'tests'))
  mkdirSync(join(dir, 'node_modules'))
  writeFileSync(join(dir, 'src', 'a.ts'), 'a')
  writeFileSync(join(dir, 'src', 'sub', 'b.ts'), 'b')
  writeFileSync(join(dir, 'bin', 'board-cli.mjs'), '#!/usr/bin/env node')
  writeFileSync(join(dir, 'tests', 't.ts'), 't')
  mkdirSync(join(checkout, 'platform', 'src'), { recursive: true })
  mkdirSync(join(checkout, 'platform', 'tests'))
  writeFileSync(join(checkout, 'platform', 'src', 'index.ts'), 'p')
  writeFileSync(join(checkout, 'platform', 'tests', 'p.test.ts'), 'pt')
  return dir
}

const rows: { name: string; edit: (dir: string) => void; changes: boolean }[] = [
  {
    name: 'a .ts file changes',
    edit: (d) => writeFileSync(join(d, 'src', 'a.ts'), 'a2'),
    changes: true,
  },
  {
    name: 'a .ts file is added in a subdirectory',
    edit: (d) => writeFileSync(join(d, 'src', 'sub', 'c.ts'), 'c'),
    changes: true,
  },
  {
    name: 'AC4: bin/board-cli.mjs changes',
    edit: (d) => writeFileSync(join(d, 'bin', 'board-cli.mjs'), 'x'),
    changes: true,
  },
  {
    name: 'AC4: a leftover bin/board-cli is not hashed',
    edit: (d) => writeFileSync(join(d, 'bin', 'board-cli'), '#!/bin/sh'),
    changes: false,
  },
  {
    name: 'AC3: a .ts file under platform/src changes',
    edit: (d) => writeFileSync(join(d, '..', 'platform', 'src', 'index.ts'), 'p2'),
    changes: true,
  },
  {
    name: 'AC3: a .ts file is added under platform/src',
    edit: (d) => writeFileSync(join(d, '..', 'platform', 'src', 'more.ts'), 'm'),
    changes: true,
  },
  {
    name: 'AC3: a file under platform/tests changes',
    edit: (d) => writeFileSync(join(d, '..', 'platform', 'tests', 'p.test.ts'), 'pt2'),
    changes: false,
  },
  {
    name: 'a .DS_Store is added',
    edit: (d) => writeFileSync(join(d, 'src', '.DS_Store'), 'x'),
    changes: false,
  },
  {
    name: 'a foo.ts.swp is added',
    edit: (d) => writeFileSync(join(d, 'src', 'foo.ts.swp'), 'x'),
    changes: false,
  },
  {
    name: 'a tests file changes',
    edit: (d) => writeFileSync(join(d, 'tests', 't.ts'), 't2'),
    changes: false,
  },
  {
    name: 'a node_modules file is added',
    edit: (d) => writeFileSync(join(d, 'node_modules', 'x.ts'), 'x'),
    changes: false,
  },
]

describe('runnerCode', () => {
  it.each(rows)('$name', ({ edit, changes }) => {
    const dir = copy()
    const before = runnerCode(dir)
    edit(dir)
    expect(runnerCode(dir) !== before).toBe(changes)
  })

  it('ignores a second copy standing in for a worktree, and is stable', () => {
    const dir = copy()
    const other = mkdtempSync(join(tmpdir(), 'fp-'))
    cpSync(join(dir, '..'), other, { recursive: true })
    const before = runnerCode(dir)
    writeFileSync(join(other, 'runner', 'src', 'a.ts'), 'changed')
    writeFileSync(join(other, 'platform', 'src', 'index.ts'), 'changed')
    expect(runnerCode(dir)).toBe(before)
    expect(runnerCode(dir)).toBe(before)
  })

  // The guard in a run's container must compute what the runner computed on its own machine.
  it('hashes each path with "/", whatever the platform’s separator', () => {
    const dir = copy()
    const hash = createHash('sha256')
    for (const file of [
      'platform/src/index.ts',
      'runner/bin/board-cli.mjs',
      'runner/src/a.ts',
      'runner/src/sub/b.ts',
    ]) {
      hash.update(file)
      hash.update('\0')
      hash.update(readFileSync(join(dir, '..', file)))
      hash.update('\0')
    }
    expect(runnerCode(dir)).toBe(hash.digest('hex'))
  })

  // The guard refuses every call when the fingerprint cannot be computed.
  it('throws when platform/src is missing', () => {
    const dir = copy()
    rmSync(join(dir, '..', 'platform'), { recursive: true })
    expect(() => runnerCode(dir)).toThrow()
  })

  it.each([
    { name: 'runner/src', path: () => join(RUNNER_DIR, 'src') },
    { name: 'platform/src', path: () => join(RUNNER_DIR, '..', 'platform', 'src') },
  ])('finds only .ts files under the real $name', ({ path }) => {
    const all = readdirSync(path(), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
    const bad = all.filter((f) => !f.endsWith('.ts'))
    expect(bad, `not a .ts file: ${bad.join(', ')}`).toEqual([])
  })
})
