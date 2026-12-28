import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRunnerId } from '../../src/runner-id.js'

const HOST = 'LAPTOP'
const LONG_HOST = 'h'.repeat(120)
const SUFFIXED = /^LAPTOP-[0-9a-f]{8}$/

const emptyHome = () => join(mkdtempSync(join(tmpdir(), 'runner-id-')), 'home')
const file = (home: string) => join(home, 'runner-id')

interface Case {
  name: string
  set?: string
  stored?: string
  folders?: string[]
  host?: string
  /** What the id must be. */
  id: string | RegExp
  /** What the file holds afterwards: null for no file, `id` for the id itself. */
  after: string | null | 'id'
}

const CASES: Case[] = [
  { name: 'a set RUNNER_ID, no file', set: 'mine', id: 'mine', after: null },
  { name: 'a set RUNNER_ID, a stored file', set: 'mine', stored: 'old', id: 'mine', after: 'old' },
  {
    name: 'a blank RUNNER_ID, a stored file',
    set: '  ',
    stored: 'old\n',
    id: 'old',
    after: 'old\n',
  },
  { name: 'an empty home', id: SUFFIXED, after: 'id' },
  { name: 'a blank file', stored: ' \n', id: SUFFIXED, after: 'id' },
  { name: 'a home with runs', folders: ['runs'], id: HOST, after: 'id' },
  { name: 'a home with worktrees', folders: ['worktrees'], id: HOST, after: 'id' },
  { name: 'a home with only repos', folders: ['repos'], id: SUFFIXED, after: 'id' },
  { name: 'a long hostname', host: LONG_HOST, id: /^h{91}-[0-9a-f]{8}$/, after: 'id' },
  {
    name: 'a long hostname in a home with runs',
    host: LONG_HOST,
    folders: ['runs'],
    id: 'h'.repeat(100),
    after: 'id',
  },
]

describe('the runner’s id (AC10)', () => {
  it.each(CASES)('resolves $name', ({ set, stored, folders = [], host = HOST, id, after }) => {
    const home = emptyHome()
    for (const folder of folders) mkdirSync(join(home, folder), { recursive: true })
    if (stored !== undefined) {
      mkdirSync(home, { recursive: true })
      writeFileSync(file(home), stored)
    }

    const resolved = resolveRunnerId(set, home, host)

    if (typeof id === 'string') expect(resolved).toBe(id)
    else expect(resolved).toMatch(id)
    const held = existsSync(file(home)) ? readFileSync(file(home), 'utf8') : null
    expect(held).toBe(after === 'id' ? resolved : after)
  })

  it('keeps the id it made, and gives another home another', () => {
    const home = emptyHome()
    const first = resolveRunnerId(undefined, home, HOST)
    expect(first).toMatch(SUFFIXED)
    expect(resolveRunnerId(undefined, home, HOST)).toBe(first)
    expect(resolveRunnerId(undefined, emptyHome(), HOST)).not.toBe(first)
  })
})
