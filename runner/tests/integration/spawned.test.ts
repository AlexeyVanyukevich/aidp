import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { endSpawned, spawnEnding } from './spawned.js'

const WINDOWS = process.platform === 'win32'
const SLEEP = 'setTimeout(() => {}, 120000)'

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}
const until = async (done: () => boolean, ms = 10_000) => {
  for (let i = 0; i < ms / 25 && !done(); i++) await new Promise((r) => setTimeout(r, 25))
}
/** A leader that starts a sleeping member, writes the member's pid to `file`, and runs `after`. */
const leader = (file: string, after: string) =>
  `const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const m = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP)}], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(file)}, String(m.pid))
${after}`
const memberPid = async (file: string) => {
  await until(() => existsSync(file))
  return Number(readFileSync(file, 'utf8'))
}

describe.skipIf(WINDOWS)('endSpawned of an exited leader', () => {
  it('ends the group it left behind, and a second call does not throw', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'spawned-')), 'member')
    const child = spawn(process.execPath, ['-e', leader(file, 'process.exit(0)')], {
      detached: true,
      stdio: 'ignore',
    })
    const pid = child.pid!
    onTestFinished(() => endSpawned(pid))
    await new Promise((r) => child.on('exit', r))
    const member = await memberPid(file)
    expect(alive(member)).toBe(true)
    await endSpawned(pid, { exited: () => true })
    await until(() => !groupAlive(pid) && !alive(member))
    expect(groupAlive(pid)).toBe(false)
    expect(alive(member)).toBe(false)
    await expect(endSpawned(pid, { exited: () => true })).resolves.toBeUndefined()
  })
})

describe('spawnEnding', () => {
  const recorded = { leader: 0, member: 0 }
  it('leaves a leader and its member running when the test returns', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'spawned-')), 'member')
    const child = spawnEnding(process.execPath, ['-e', leader(file, SLEEP)], { stdio: 'ignore' })
    recorded.leader = child.pid!
    recorded.member = await memberPid(file)
    expect(alive(recorded.leader)).toBe(true)
    expect(alive(recorded.member)).toBe(true)
  })

  it('has ended both by the next test', async () => {
    onTestFinished(() => endSpawned(recorded.leader))
    onTestFinished(() => endSpawned(recorded.member))
    expect(recorded.leader).toBeGreaterThan(0)
    await until(() => !alive(recorded.leader) && !alive(recorded.member))
    expect(alive(recorded.leader)).toBe(false)
    expect(alive(recorded.member)).toBe(false)
    if (!WINDOWS) expect(groupAlive(recorded.leader)).toBe(false)
  })
})

describe('endSpawned on Windows', () => {
  interface Row {
    name: string
    options: { exited?: () => boolean }
    calls: number
  }
  const ROWS: Row[] = [
    { name: 'exited', options: { exited: () => true }, calls: 0 },
    { name: 'not exited', options: { exited: () => false }, calls: 1 },
    { name: 'no getter', options: {}, calls: 1 },
  ]
  it.each(ROWS)('AC9: $name ends the tree $calls time(s)', async ({ options, calls }) => {
    const seen: { pid: number; graceMs: number }[] = []
    await endSpawned(4242, {
      ...options,
      platform: 'win32',
      endTree: async (pid, o) => {
        seen.push({ pid, graceMs: o.graceMs })
      },
    })
    expect(seen).toEqual(calls === 0 ? [] : [{ pid: 4242, graceMs: 0 }])
  })
})
