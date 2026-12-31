import { describe, expect, it, onTestFinished } from 'vitest'
import { endSpawned } from '../spawned.js'
import { fleet, useScenarioBoard, WINDOWS } from './harness.js'

useScenarioBoard(import.meta.filename)

const recorded = { pid: 0 }
const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

describe('a daemon a test leaves running', () => {
  it('starts one and returns without stopping it', async () => {
    recorded.pid = fleet({}).child().pid
    expect(recorded.pid).toBeGreaterThan(0)
  })

  it.skipIf(WINDOWS)('is gone by the next test', async () => {
    onTestFinished(() => endSpawned(recorded.pid))
    for (let i = 0; i < 400 && groupAlive(recorded.pid); i++)
      await new Promise((r) => setTimeout(r, 25))
    expect(groupAlive(recorded.pid)).toBe(false)
  })
})
