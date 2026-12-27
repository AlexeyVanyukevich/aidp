import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type BoardApi } from '../../src/api.js'
import type { HelpWork, IdeasWork, MockupWork, RunnerEvent, Work } from '../../src/contract.js'
import { Daemon } from '../../src/daemon.js'
import type { Phases } from '../../src/delivery.js'
import { realExec } from '../../src/exec.js'
import { Git } from '../../src/git.js'
import { carryHelp, carryIdeas, carryMockup, type HelpDeps } from '../../src/help.js'
import type { ProcessDeps, ProcessInput } from '../../src/phases/process.js'
import { runPaths } from '../../src/run-steps.js'
import { START, checkpoint, harness, resume, withPlan } from '../unit/run-harness.js'
import { targetRepository, useTestGitIdentity } from './target-repo.js'

/** A help's or ideas run's process: it stays open until it is told to stop. */
const sessions = vi.hoisted(() => ({ started: 0, ended: 0 }))
vi.mock('../../src/phases/process.js', async (importActual) => ({
  ...(await importActual<typeof import('../../src/phases/process.js')>()),
  runProcess: async (_input: ProcessInput, deps: ProcessDeps) => {
    sessions.started += 1
    await aborted(deps.signal)
    sessions.ended += 1
    return {
      exitCode: null,
      stopped: 'cancelled',
      interrupted: true,
      normalizer: { result: null, sessionId: null, reportedCost: () => ({}), totals: () => null },
      stderrTail: '',
      ceiling: null,
    }
  },
}))

const aborted = (signal: AbortSignal | undefined) =>
  new Promise<void>((done) => {
    if (signal === undefined) return
    if (signal.aborted) return done()
    signal.addEventListener('abort', () => done(), { once: true })
  })

/** The hosted board's answer to a key it does not take; a local board's carries no details. */
const refusedKey = () =>
  new ApiError(401, 'POST /api/runner/claim answered 401: refused run', {
    error: 'unauthorized',
    message: 'Missing or invalid credential',
    details: { runner_keys: 'registered' },
  })
const plainRefusal = () =>
  new ApiError(401, 'POST /api/runner/claim answered 401', {
    error: 'unauthorized',
    message: 'Missing or invalid credential',
  })

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const limit = Date.now() + ms
  while (!check()) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}

let log: string[]
beforeEach(() => {
  log = []
  sessions.started = 0
  sessions.ended = 0
  vi.spyOn(console, 'log').mockImplementation((line: string) => void log.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: string) => void log.push(String(line)))
})
afterEach(() => vi.restoreAllMocks())
const runnersLines = () => log.filter((line) => line.includes('Runners page'))

describe('a claim the board refuses the key of (AC20)', () => {
  it('logs one line for all four loops, again only after an accepted claim, and retries', async () => {
    const h = harness({})
    let answer: 'refused' | 'accepted' = 'refused'
    const seen = { main: 0, title: 0, help: 0, ideas: 0, accepted: 0 }
    const claim = async (lane: keyof typeof seen) => {
      await sleep(2)
      if (answer === 'refused') {
        seen[lane] += 1
        throw refusedKey()
      }
      seen.accepted += 1
      return null
    }
    const api = {
      claim: (_id: string, _wait: number, kinds?: readonly string[]) =>
        claim(kinds?.includes('title') === true ? 'title' : 'main'),
      claimHelp: () => claim('help'),
      claimIdeas: () => claim('ideas'),
    } as unknown as BoardApi
    const daemon = new Daemon(h.deps.config, {
      api,
      git: h.deps.git,
      fingerprint: () => 'code',
      backoffMs: 5,
    })
    const stop = new AbortController()
    let ended = false
    const loop = daemon.loop(stop.signal).then(() => {
      ended = true
    })
    const lanes = ['main', 'title', 'help', 'ideas'] as const
    await until(() => lanes.every((lane) => seen[lane] >= 2), 'two refusals of each loop')
    const before = runnersLines().length
    answer = 'accepted'
    await until(() => seen.accepted > 0, 'an accepted claim')
    const refusals = lanes.reduce((sum, lane) => sum + seen[lane], 0)
    answer = 'refused'
    await until(
      () => lanes.reduce((sum, lane) => sum + seen[lane], 0) >= refusals + 8,
      'refusals again',
    )
    const after = runnersLines().length
    const running = !ended
    stop.abort()
    await loop
    expect({ before, after, running }).toEqual({ before: 1, after: 2, running: true })
    expect(runnersLines()[0]).toContain('refused')
  })
})

/** A daemon carrying one delivery run over the delivery harness, its heartbeats scripted. */
function carrying(options: {
  work: Work
  heartbeat: (h: ReturnType<typeof harness>) => ApiError | null
  heartbeatMs?: number
  /** A process of the run's first phase stays open until the run is stopped. */
  holdPhase?: boolean
  /** The test command stays open until it is stopped. */
  holdTests?: boolean
}) {
  const h = withPlan(harness({}))
  const held = { open: false, stopped: false }
  const hold = async (signals: (AbortSignal | undefined)[]) => {
    held.open = true
    await Promise.race(signals.filter((s) => s !== undefined).map(aborted))
    held.stopped = true
  }
  let refusing = false
  const sendEvents = h.deps.api.sendEvents.bind(h.deps.api)
  const api = {
    ...h.deps.api,
    claim: async () => options.work,
    heartbeat: async (_id: string, ids: string[]) => {
      const error = options.heartbeat(h)
      if (error !== null) {
        // A removed runner's run tokens are refused from the same moment, with no details.
        if (error.message.includes('refused run')) refusing = true
        throw error
      }
      return { cancel: [] as string[], pause: [] as string[], ids }
    },
    sendEvents: async (token: string, events: RunnerEvent[]) => {
      if (refusing && held.stopped) throw plainRefusal()
      return sendEvents(token, events)
    },
  } as unknown as BoardApi
  const start: Phases['start'] = async (input, deps, ids, commits) => {
    if (options.holdPhase === true) {
      await hold([deps.signal, deps.shutdown])
      // What the ending process still had to say.
      await deps.sink.send([])
    }
    return h.deps.phases.start(input, deps, ids, commits)
  }
  const daemon = new Daemon(
    { ...h.deps.config, heartbeatMs: options.heartbeatMs ?? 10 },
    {
      api,
      git: h.deps.git,
      phases: { ...h.deps.phases, start },
      runTests:
        options.holdTests === true
          ? async (command, cwd, opts) => {
              await hold([opts.signal])
              return h.deps.runTests!(command, cwd, opts)
            }
          : h.deps.runTests!,
      checkCommand: h.deps.checkCommand!,
      keepAwake: { take: () => () => {} },
      fingerprint: () => 'code',
    },
  )
  return { h, daemon, held }
}

const pushAt = resume(checkpoint('push', 1), null)

describe('a heartbeat the board refuses the key of (AC21)', () => {
  const rows: { name: string; options: Omit<Parameters<typeof carrying>[0], 'heartbeat'> }[] = [
    { name: 'a session', options: { work: START, holdPhase: true } },
    {
      name: 'a test command',
      options: { work: resume(checkpoint('tests', 1), null), holdTests: true },
    },
  ]
  it.each(rows)('stops $name, ends nothing and keeps the worktree', async ({ options }) => {
    const t = carrying({ ...options, heartbeat: () => refusedKey() })
    const running = t.daemon.runOnce()
    await until(() => t.held.stopped, 'the run to be stopped')
    const outcome = await running
    expect(outcome).toBe('released')
    expect(t.h.runEnd()).toBeUndefined()
    expect(t.h.writes).toEqual([])
    expect(existsSync(t.h.worktree)).toBe(true)
  })

  // The heartbeat never fires by itself: only the check before the write can notice.
  const writes: {
    name: string
    refusedOnce: (h: ReturnType<typeof harness>) => boolean
    expected: number
  }[] = [
    { name: 'pushes no branch', refusedOnce: () => true, expected: 0 },
    {
      name: 'opens no pull request after its push',
      refusedOnce: (h) => h.gitCalls.some((call) => call.startsWith('push ')),
      expected: 1,
    },
  ]
  it.each(writes)('$name', async (row) => {
    const t = carrying({
      work: pushAt,
      heartbeatMs: 60_000,
      heartbeat: (h) => (row.refusedOnce(h) ? refusedKey() : null),
    })
    const outcome = await t.daemon.runOnce()
    expect(t.h.writes).toHaveLength(row.expected)
    expect(outcome).toBe('released')
    expect(t.h.runEnd()).toBeUndefined()
    expect(existsSync(t.h.worktree)).toBe(true)
  })
})

describe('any other 401 (AC48)', () => {
  it('names no Runners page and leaves the session running', async () => {
    let beats = 0
    const t = carrying({
      work: START,
      holdPhase: true,
      heartbeat: () => {
        beats += 1
        return plainRefusal()
      },
    })
    // The claim loops, where a refused key's line is written, meet the same plain answer.
    const seen = { main: 0, title: 0, help: 0, ideas: 0 }
    const claim = async (lane: keyof typeof seen) => {
      await sleep(2)
      seen[lane] += 1
      throw plainRefusal()
    }
    const claiming = new Daemon(t.h.deps.config, {
      api: {
        claim: (_id: string, _wait: number, kinds?: readonly string[]) =>
          claim(kinds?.includes('title') === true ? 'title' : 'main'),
        claimHelp: () => claim('help'),
        claimIdeas: () => claim('ideas'),
      } as unknown as BoardApi,
      git: t.h.deps.git,
      fingerprint: () => 'code',
      backoffMs: 5,
    })
    const stop = new AbortController()
    const loop = claiming.loop(stop.signal)
    await until(() => Object.values(seen).every((count) => count >= 2), 'two refusals of each loop')
    stop.abort()
    await loop
    const shutdown = new AbortController()
    const run = t.daemon.runOnce(shutdown.signal)
    await until(() => t.held.open && beats >= 3, 'the session and its heartbeats')
    const stoppedWhileRefused = t.held.stopped
    shutdown.abort()
    await run
    expect(stoppedWhileRefused).toBe(false)
    expect(runnersLines()).toEqual([])
  })
})

describe('a help, an ideas and a mockup run whose heartbeat is refused (AC49)', () => {
  beforeAll(useTestGitIdentity)

  const HELP_RUN = '33333333-3333-4333-8333-333333333333'
  const rows: {
    name: string
    carry: (repo: string, deps: HelpDeps) => Promise<void>
  }[] = [
    {
      name: 'a decision help',
      carry: (repo, deps) =>
        carryHelp(
          {
            id: 'help-1',
            mode: 'check',
            decision: 'mark_done',
            subject: null,
            approval_id: null,
            question_index: null,
            decision_work: {
              repo_path: repo,
              base_branch: 'main',
              links: [],
              checkout: { source: 'base' },
            },
            phase_id: 'p',
            attempt: 1,
            run: {
              id: HELP_RUN,
              number: 1,
              worktree_path: null,
              task: { id: 't', key: 'PAY-1', title: 'T', budget_usd: null },
            },
          } satisfies HelpWork,
          deps,
        ),
    },
    {
      name: 'an ideas run',
      carry: (repo, deps) =>
        carryIdeas(
          {
            run: { id: HELP_RUN, number: 1, note: null, worktree_path: null },
            project: { key: 'PAY', name: 'Pay', repo_path: repo, base_branch: 'main' },
            links: [],
          } satisfies IdeasWork,
          deps,
        ),
    },
    {
      name: 'a mockup run',
      carry: (repo, deps) =>
        carryMockup(
          {
            run: { id: HELP_RUN, number: 1, request: 'kits', note: null, worktree_path: null },
            project: { key: 'PAY', name: 'Pay', repo_path: repo, base_branch: 'main' },
            links: [],
            draw: null,
          } satisfies MockupWork,
          deps,
        ),
    },
  ]

  it.each(rows)('$name ends its process and removes its checkout', async ({ carry }) => {
    const home = mkdtempSync(join(tmpdir(), 'refused-home-'))
    const failed: string[] = []
    let refuse = false
    const refusing = async () => {
      if (!refuse) return { stop: [] as string[] }
      throw refusedKey()
    }
    const api = {
      helpHeartbeat: refusing,
      ideasHeartbeat: refusing,
      mockupsHeartbeat: refusing,
      issueMockupToken: async () => 'token',
      failMockup: async () => void failed.push('mockup'),
      issueHelpToken: async () => 'token',
      issueIdeasToken: async () => 'token',
      sendEvents: async () => {
        if (refuse) throw plainRefusal()
        return 1
      },
      retire: async () => undefined,
      failHelp: async () => void failed.push('help'),
      failIdeas: async () => void failed.push('ideas'),
    } as unknown as BoardApi
    const carried = carry(targetRepository().repo, {
      api,
      git: new Git(realExec, 'gh'),
      config: {
        ...harness({}).deps.config,
        home,
        heartbeatMs: 10,
      },
      runnerCode: 'code',
    })
    const { worktree, runDir } = runPaths(home, HELP_RUN)
    await until(() => sessions.started === 1, 'the session', 30_000)
    refuse = true
    await until(() => sessions.ended === 1, 'the process to be stopped')
    await carried
    expect([existsSync(worktree), existsSync(runDir)]).toEqual([false, false])
    expect(failed).toEqual([])
  })
})
