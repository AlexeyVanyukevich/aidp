import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runPaths } from '../../../src/run-steps.js'
import { useScenarioBoard, SAVE, api, draftingTask, fleet, rawLog, until } from './harness.js'

useScenarioBoard(import.meta.filename)

interface Mockups {
  requests: { id: string; status: string; reason: string | null }[]
  suggestions: { name: string }[]
}

const view = () => api<Mockups>('GET', '/api/projects/PAY/mockups')
const request = () => api<{ id: string }>('POST', '/api/projects/PAY/kit-suggestions', {})
const latest = async () => (await view()).requests[0]

const KIT = (name: string) => ({
  name,
  registry: null,
  source: 'linked',
  reason: 'the project holds it',
  adoption_cost: 'none',
})
const SAVE_KITS = {
  tool: 'save_kit_suggestions',
  args: { kits: [KIT('alpha'), KIT('beta'), KIT('gamma')] },
}

describe('the mockup run on the help lane', () => {
  it('runs a kits request with no task, saves its suggestions and removes its checkout', async () => {
    const f = fleet({ mockup: [[SAVE_KITS]] })
    const { id } = await request()
    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await latest())?.status === 'succeeded', 'the kits run', 30_000)
    stop.abort()
    await loop
    expect((await view()).suggestions.map((s) => s.name)).toEqual(['alpha', 'beta', 'gamma'])
    const call = f.calls().find((c) => c.agent === 'mockup')
    expect(call?.prompt).toContain('<mockup_run key="PAY-kits" request="kits">')
    expect(call?.prompt).not.toContain('<task')
    expect(Object.values(runPaths(f.home, id)).filter((path) => existsSync(path))).toEqual([])
  }, 60_000)

  it('is never claimed by the main lane (AC16)', async () => {
    const f = fleet({ 'spec-writer': [[SAVE]], mockup: [[{ sleep: 6_000 }]] })
    await request()
    expect(await f.daemon().runOnce()).toBe(false)
    expect((await latest())?.status).toBe('queued')
    const stop = new AbortController()
    const loop = f.daemon().helpLoop(stop.signal)
    await until(async () => (await latest())?.status === 'running', 'the mockup run to start')
    await draftingTask()
    expect(await f.daemon().runOnce()).not.toBe(false)
    expect(rawLog(f)).toContain('"agent":"spec-writer"')
    await until(async () => (await latest())?.status === 'failed', 'the run to end', 30_000)
    stop.abort()
    await loop
    expect(await latest()).toMatchObject({ reason: 'the session saved nothing' })
  }, 60_000)
})
