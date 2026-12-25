import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { BoardApi } from '../../../src/api.js'
import { runnerCode } from '../../../src/fingerprint.js'
import { runPhase, type PhaseDeps } from '../../../src/phases/phase.js'
import { EventSink } from '../../../src/sink.js'
import { runTestCommand } from '../../../src/test-command.js'
import { cleanUp, docker, engine, images, suite, suiteRun, type SuiteRun } from './fixtures.js'

const api = {
  issueToken: async () => 'phase-token',
  retire: async () => undefined,
  sendEvents: async (_: string, batch: unknown[]) => batch.length,
} as unknown as BoardApi

/** How long the process that ignores every signal would last: its mark in `docker top`. */
const DEAF = '4242'

/** Whether the deaf process is in the run's container; a stopped container has none. */
async function deafIn(run: SuiteRun): Promise<boolean> {
  const top = await engine.run(['top', `board-run-${run.id}`])
  return top.code === 0 && top.stdout.includes(`sleep ${DEAF}`)
}

const started = (run: SuiteRun) =>
  vi.waitFor(async () => expect(await deafIn(run)).toBe(true), {
    timeout: 120_000,
    interval: 500,
  })

/** A phase whose Claude, and a child of it, ignore the interrupt. */
function deafPhase(run: SuiteRun, deps: Partial<PhaseDeps>) {
  return runPhase(
    {
      runId: run.id,
      phase: 'build',
      attempt: 1,
      handoff: JSON.stringify([{ deaf: DEAF }]),
      worktree: run.worktree,
      runDir: run.runDir,
      budgetUsd: null,
    },
    {
      api,
      sink: new EventSink(api, join(run.runDir, 'events.ndjson'), () => 'phase-token'),
      claudeBin: 'claude',
      boardUrl: 'http://127.0.0.1:1',
      runnerCode: runnerCode(),
      allowUntested: false,
      box: run.box,
      timing: { pauseGraceMs: 500, stopGraceMs: 2_000, markerPollMs: 200 },
      ...deps,
    },
  )
}

const deafCommand = (run: SuiteRun, options: { timeoutMs: number; signal?: AbortSignal }) =>
  runTestCommand(`trap '' INT TERM HUP; sleep ${DEAF}`, run.worktree, {
    ...options,
    box: run.box,
  })

describe.skipIf(suite === null)('the processes and storage of a run’s container', () => {
  afterAll(cleanUp)

  it.each(['cancel', 'stop', 'pause'])(
    'leaves no process of a phase after a %s (AC25)',
    async (how) => {
      const run = suiteRun()
      const ending = new AbortController()
      let paused = false
      const phase = deafPhase(run, {
        ...(how === 'cancel' ? { signal: ending.signal } : {}),
        ...(how === 'stop' ? { shutdown: ending.signal } : {}),
        pauseRequested: () => paused,
      })
      await started(run)
      if (how === 'pause') paused = true
      else ending.abort()
      await phase
      expect(await deafIn(run)).toBe(false)
    },
  )

  it.each(['timeout', 'stop'])(
    'leaves no process of a test command after a %s (AC25)',
    async (how) => {
      const run = suiteRun()
      await run.box.ensure()
      const stop = new AbortController()
      const command = deafCommand(run, {
        timeoutMs: how === 'timeout' ? 5_000 : 600_000,
        signal: stop.signal,
      })
      if (how === 'stop') {
        await started(run)
        stop.abort()
      }
      const ran = await command
      expect(ran.timedOut).toBe(how === 'timeout')
      expect(await deafIn(run)).toBe(false)
    },
  )

  it('ends what a killed daemon left before the run goes on (AC25)', async () => {
    const run = suiteRun()
    await run.box.ensure()
    const left = await run.box.spawn(
      ['sh', '-c', `trap '' INT TERM HUP; sleep ${DEAF}`],
      run.box.commandEnv(),
    )
    left.stdin.end()
    await started(run)
    // A later daemon's first use of the container.
    await run.again().ensure()
    expect(await deafIn(run)).toBe(false)
  })

  it('keeps its files through a stop, and loses all but the image at removal (AC27)', async () => {
    const run = suiteRun()
    const name = `board-run-${run.id}`
    await run.box.ensure()
    await docker('exec', name, 'sh', '-c', 'echo stored > /var/lib/docker/kept')
    writeFileSync(join(run.worktree, 'kept'), 'cloned\n')
    await run.box.stop()
    expect(await docker('inspect', '--format', '{{.State.Running}}', name)).toBe('false')

    const later = run.again()
    await later.ensure()
    expect(await docker('exec', name, 'cat', '/var/lib/docker/kept')).toBe('stored')
    expect(await docker('exec', name, 'cat', '/board/worktree/kept')).toBe('cloned')

    await later.remove()
    expect((await engine.run(['inspect', name])).code).not.toBe(0)
    expect((await engine.run(['volume', 'inspect', name])).code).not.toBe(0)
    expect((await engine.run(['image', 'inspect', images().defaultTag])).code).toBe(0)
    expect(existsSync(join(run.worktree, 'kept'))).toBe(true)
    expect(readFileSync(join(run.worktree, 'kept'), 'utf8')).toBe('cloned\n')
  })
})
