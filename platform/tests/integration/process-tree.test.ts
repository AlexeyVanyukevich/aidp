import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeProcess, endTree, isAlive, nodeHost } from '../../src/index.js'

// AC6: a parent, its child and a grandchild, each a node process that writes its pid and waits.
const LINK = `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const [dir, depth] = process.argv.slice(1)
writeFileSync(require('node:path').join(dir, 'pid-' + depth), String(process.pid))
if (Number(depth) < 3) spawn(process.execPath, ['-e', process.env.LINK, dir, String(Number(depth) + 1)], { stdio: 'ignore', windowsHide: true })
setInterval(() => {}, 1000)
`

const until = async (ok: () => boolean, ms: number) => {
  const deadline = Date.now() + ms
  while (!ok() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
  return ok()
}

describe('endTree on this OS', () => {
  it('AC6: ends a parent, its child and its grandchild within 5 s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tree-'))
    const parent = spawn(process.execPath, ['-e', LINK, dir, '1'], {
      env: { ...process.env, LINK },
      stdio: 'ignore',
      // As the runner starts what it may end: a group of its own off Windows.
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    const files = [1, 2, 3].map((n) => join(dir, `pid-${n}`))
    expect(await until(() => files.every((f) => existsSync(f)), 10_000)).toBe(true)
    await new Promise((done) => setTimeout(done, 100))
    const pids = files.map((f) => Number(readFileSync(f, 'utf8')))
    expect(pids.every((pid) => isAlive(pid, nodeHost))).toBe(true)

    await endTree(parent.pid!, { platform: process.platform, host: nodeHost, graceMs: 1_000 })
    expect(await until(() => pids.every((pid) => !isAlive(pid, nodeHost)), 5_000)).toBe(true)
  }, 30_000)

  it('describes this process: its command and a start time before now', () => {
    const described = describeProcess(process.pid, { platform: process.platform, host: nodeHost })
    expect(described).not.toBeNull()
    expect(described!.command.toLowerCase()).toContain('node')
    expect(described!.startedAt.getTime()).toBeLessThanOrEqual(Date.now())
    expect(described!.startedAt.getTime()).toBeGreaterThan(Date.now() - 24 * 3_600_000)
  })
})
