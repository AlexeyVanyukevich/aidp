import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BoardApi } from '../../src/api.js'
import type { RunnerConfig } from '../../src/config.js'
import type { Work } from '../../src/contract.js'
import { STOP_REQUEST } from '@board/platform'
import { Daemon, stopSignals, watchStop } from '../../src/daemon.js'
import type { Phases } from '../../src/delivery.js'
import {
  NOW,
  RUN,
  START,
  checkpoint,
  harness,
  resume,
  withPlan,
  type Script,
} from './run-harness.js'

const helpMock = vi.hoisted(() => ({ carry: vi.fn() }))
vi.mock('../../src/help.js', async (original) => {
  const real = await original<typeof import('../../src/help.js')>()
  helpMock.carry.mockImplementation(real.carryHelp)
  return { ...real, carryHelp: helpMock.carry }
})

const START_CODE = 'start-code'
const MOVED = 'moved-code'
/** A read that throws, as one does when a pull removes a file between the listing and the read. */
const UNREADABLE = 'unreadable'

const cleanup: Work = {
  kind: 'cleanup',
  run: { id: RUN.id, repo_path: '/repo', worktree_path: null },
}
const RESUME = resume(checkpoint('build', 1, 'p'), 'INTERRUPTED')

afterEach(() => vi.restoreAllMocks())

/** A daemon over the delivery harness, a scripted board and a scripted fingerprint. */
function setUp(options: {
  fingerprints: string[]
  claims?: (Work | null)[]
  /** What the title lane's claims return, in turn. */
  titleClaims?: (Work | null)[]
  cancel?: string[]
  now?: Date
  clock?: () => Date
  config?: Partial<RunnerConfig>
  /** How long a title claim stays open before it returns. */
  titleClaimMs?: number
  /** Every heartbeat is sent, and fails, as one does while the board is down. */
  heartbeatFails?: boolean
  script?: Script
  /** The fingerprint, read live, instead of the scripted reads. */
  code?: () => string
  /** What the help lane's claims return, in turn. */
  helpClaims?: { id: string }[]
  /** Every run's first phase waits for this. */
  gate?: Promise<void>
}) {
  const h = withPlan(harness(options.script ?? {}))
  /** What the gated phases saw: runs in a phase now and at most, their shutdown signals. */
  const phaseSeen = {
    now: 0,
    peak: 0,
    starts: 0,
    shutdowns: [] as (AbortSignal | undefined)[],
    handoffFileThere: [] as boolean[],
  }
  const seenRuns = new Set<string>()
  const gatedStart: Phases['start'] = async (input, deps, ids, commits) => {
    // Only a run's first phase waits at the gate, and counts as the run being carried.
    if (!seenRuns.has(input.runId)) {
      seenRuns.add(input.runId)
      phaseSeen.starts += 1
      phaseSeen.shutdowns.push(deps.shutdown)
      phaseSeen.handoffFileThere.push(existsSync(handoffPathOf(h.home)))
      phaseSeen.now += 1
      phaseSeen.peak = Math.max(phaseSeen.peak, phaseSeen.now)
      try {
        await options.gate
      } finally {
        phaseSeen.now -= 1
      }
    }
    return h.deps.phases.start(input, deps, ids, commits)
  }
  const titleOpen = { now: 0, peak: 0 }
  const helpClaims = [...(options.helpClaims ?? [])]
  let helpAsked = 0
  /** The fake hold: when it was taken and released, and how many stages had run by then. */
  const hold: { event: 'take' | 'release'; stages: number }[] = []
  const keepAwake = {
    take: () => {
      hold.push({ event: 'take', stages: h.calls.length })
      return () => void hold.push({ event: 'release', stages: h.calls.length })
    },
  }
  const clock = options.clock ?? (() => options.now ?? NOW)
  const log: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: string) => void log.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: string) => void log.push(String(line)))
  const events: string[] = []
  const claims = [...(options.claims ?? [])]
  const titleClaims = [...(options.titleClaims ?? [])]
  /** The kinds each claim request asked for, in order. */
  const asked: (readonly string[] | undefined)[] = []
  /** Each heartbeat: when it was sent, by the daemon's clock, and for which runs. */
  const beats: { at: string; runIds: string[] }[] = []
  const reads = options.fingerprints
  let read = 0
  const api = {
    ...h.deps.api,
    claim: async (_runnerId: string, _waitMs: number, kinds?: readonly string[]) => {
      asked.push(kinds)
      const title = kinds?.some((kind) => kind === 'title' || kind === 'rephrase') === true
      events.push(title ? 'claim:title' : 'claim')
      if (title) {
        titleOpen.now += 1
        titleOpen.peak = Math.max(titleOpen.peak, titleOpen.now)
      }
      await new Promise((done) => setTimeout(done, title ? (options.titleClaimMs ?? 2) : 2))
      if (title) titleOpen.now -= 1
      return (title ? titleClaims : claims).shift() ?? null
    },
    // The help lane finds nothing. Without this its claim throws, and the lane sits out the
    // daemon's five-second backoff before the loop can end.
    claimHelp: async () => {
      helpAsked += 1
      await new Promise((done) => setTimeout(done, 2))
      return helpClaims.shift() ?? null
    },
    // Ideas runs share the help lane, and it finds none of them either.
    claimIdeas: async () => {
      await new Promise((done) => setTimeout(done, 2))
      return null
    },
    // Mockup runs share the help lane as well.
    claimMockups: async () => {
      await new Promise((done) => setTimeout(done, 2))
      return null
    },
    heartbeat: async (_runnerId: string, runIds: string[]) => {
      beats.push({ at: clock().toISOString(), runIds })
      if (options.heartbeatFails === true) throw new Error('fetch failed')
      events.push(`heartbeat (stages so far: ${h.calls.length})`)
      return { cancel: options.cancel ?? [], pause: [] }
    },
  } as unknown as BoardApi
  const exits: number[] = []
  const settles: number[] = []
  const handoffPath = join(h.home, 'handoff.json')
  const daemon = new Daemon(
    { ...h.deps.config, ...options.config },
    {
      api,
      git: h.deps.git,
      phases: { ...h.deps.phases, start: gatedStart },
      runTests: h.deps.runTests!,
      checkCommand: h.deps.checkCommand!,
      keepAwake,
      clock,
      fingerprint: () => {
        if (options.code !== undefined) return options.code()
        read += 1
        const value = reads[Math.min(read - 1, reads.length - 1)] ?? START_CODE
        if (value === UNREADABLE) throw new Error('ENOENT: no such file or directory')
        return value
      },
      exit: (status) => void exits.push(status),
      settle: async () => void settles.push(read),
      handoffPath,
    },
  )
  return {
    h,
    daemon,
    hold,
    log,
    events,
    beats,
    exits,
    settles,
    handoffPath,
    asked,
    phaseSeen,
    titleOpen,
    helpAsked: () => helpAsked,
    reads: () => read,
  }
}

const handoffPathOf = (home: string) => join(home, 'handoff.json')
const never = new AbortController().signal
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function until(check: () => boolean, what: string, ms = 2_000): Promise<void> {
  const limit = Date.now() + ms
  while (!check()) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}
/** A gate a test opens when it chooses. */
function gate() {
  let open!: () => void
  const promise = new Promise<void>((done) => {
    open = done
  })
  return { promise, open }
}
const startOf = (id: string): Work => ({ kind: 'start', run: { ...RUN, id } })
const MAIN_ASKS = (t: { asked: (readonly string[] | undefined)[] }) =>
  t.asked.filter((kinds) => kinds?.includes('delivery') === true).length

describe('the moved-code check before a claim', () => {
  // The daemon reads once for its start fingerprint, then the check reads.
  const rows: {
    name: string
    reads: string[]
    readsAfterStart: number
    settled: boolean
    claimed: boolean
    exit: number | null
  }[] = [
    {
      name: 'the start fingerprint',
      reads: [START_CODE, START_CODE],
      readsAfterStart: 1,
      settled: false,
      claimed: true,
      exit: null,
    },
    {
      name: 'the same new value twice',
      reads: [START_CODE, MOVED, MOVED],
      readsAfterStart: 2,
      settled: true,
      claimed: false,
      exit: 75,
    },
    {
      name: 'a new value, then another',
      reads: [START_CODE, MOVED, 'again', START_CODE],
      readsAfterStart: 2,
      settled: true,
      claimed: true,
      exit: null,
    },
    {
      name: 'a read that fails, then the start fingerprint',
      reads: [START_CODE, UNREADABLE, START_CODE],
      readsAfterStart: 2,
      settled: true,
      claimed: true,
      exit: null,
    },
    {
      name: 'two reads that fail',
      reads: [START_CODE, UNREADABLE, UNREADABLE, START_CODE],
      readsAfterStart: 2,
      settled: true,
      claimed: true,
      exit: null,
    },
  ]
  it.each(rows)('reads $name', async (row) => {
    const t = setUp({ fingerprints: row.reads })
    const stop = new AbortController()
    // One pass of the loop: the claim returns nothing, then the loop is stopped.
    const run = t.daemon.loop(stop.signal)
    await new Promise((done) => setTimeout(done, 20))
    stop.abort()
    await run
    expect(t.events.includes('claim')).toBe(row.claimed)
    expect(t.settles.length).toBe(row.settled ? 1 : 0)
    expect(t.exits).toEqual(row.exit === null ? [] : [row.exit])
    if (row.exit !== null)
      expect(t.log.some((l) => l.startsWith('board-cli: ') && l.includes('restarting'))).toBe(true)
    expect(t.reads() - 1).toBeGreaterThanOrEqual(row.readsAfterStart)
  })

  it('never exits for a daemon whose code has not moved', async () => {
    const t = setUp({ fingerprints: [START_CODE] })
    const stop = new AbortController()
    const run = t.daemon.loop(stop.signal)
    await new Promise((done) => setTimeout(done, 20))
    stop.abort()
    await run
    expect(t.exits).toEqual([])
  })
})

describe('a claim that returns work after the code moved', () => {
  // Start fingerprint, then the check after the claim reads the moved value twice.
  const moved = [START_CODE, MOVED, MOVED, MOVED]

  it.each<[string, Work]>([
    ['a start', START],
    ['a resume', RESUME],
  ])('hands %s on and exits 75 without carrying it out', async (_name, work) => {
    let t!: ReturnType<typeof setUp>
    t = setUp({
      fingerprints: moved,
      code: () => (t !== undefined && MAIN_ASKS(t) >= 1 ? MOVED : START_CODE),
      claims: [work],
    })
    await t.daemon.loop(never)
    expect(JSON.parse(readFileSync(t.handoffPath, 'utf8'))).toEqual([
      { work: JSON.parse(JSON.stringify(work)), claimed_at: NOW.toISOString() },
    ])
    expect(t.h.calls).toEqual([])
    expect(t.exits).toEqual([75])
    expect(t.log.some((l) => l.startsWith('board-cli: ') && l.includes('handed'))).toBe(true)
  })

  // The daemon waits 100 ms (claim wait + grace) for the title lane, whose claim stays open 250 ms.
  const WAIT_MS = 100
  it.each([
    { name: 'that get through', fail: false, stamp: 'the last heartbeat' },
    { name: 'that fail', fail: true, stamp: 'the claim' },
  ])(
    'heartbeats a claim while the title lane is waited for; with heartbeats $name, stamps $stamp',
    async ({ fail }) => {
      const started = Date.now()
      // The start read; the loops' shared check before their claims; the check after the claim.
      const t = setUp({
        fingerprints: [START_CODE, START_CODE, MOVED, MOVED],
        claims: [START],
        titleClaimMs: 250,
        heartbeatFails: fail,
        config: { claimWaitMs: WAIT_MS, stopGraceMs: 0, heartbeatMs: 20 },
        clock: () => new Date(NOW.getTime() + (Date.now() - started)),
      })
      await t.daemon.loop(new AbortController().signal)
      const held = t.beats.filter((b) => b.runIds.includes(RUN.id))
      expect(held.length).toBeGreaterThanOrEqual(2)
      const [handed] = JSON.parse(readFileSync(t.handoffPath, 'utf8')) as { claimed_at: string }[]
      const stamped = Date.parse(handed!.claimed_at)
      if (fail) {
        // The claim's own moment: before the wait, never its end.
        expect(stamped).toBeLessThan(NOW.getTime() + WAIT_MS)
      } else {
        // The daemon reads its clock just before the heartbeat the board records.
        const last = Date.parse(held.at(-1)?.at ?? '')
        expect(stamped).toBeLessThanOrEqual(last)
        expect(stamped).toBeGreaterThan(last - 10)
      }
      expect(t.exits).toEqual([75])
    },
  )

  it('carries a cleanup out itself, writes no handoff and exits 75 before another claim', async () => {
    // The start read and the check before the claim see the start value; the rest see the move.
    const t = setUp({ fingerprints: [START_CODE, START_CODE, MOVED], claims: [cleanup] })
    const stop = new AbortController()
    await t.daemon.loop(stop.signal)
    expect(existsSync(t.handoffPath)).toBe(false)
    expect(t.h.gitCalls).toEqual(['remove'])
    expect(t.events.filter((e) => e === 'claim')).toHaveLength(1)
    expect(t.exits).toEqual([75])
  })
})

describe('takeOverClaim', () => {
  const FRESH = NOW.toISOString()
  const STALE = new Date(NOW.getTime() - 60_000).toISOString()
  const hand = (work: unknown, claimedAt: string) => JSON.stringify({ work, claimed_at: claimedAt })
  const rows: {
    name: string
    write: (path: string) => void
    cancel?: boolean
    heartbeat: boolean
    carried: string[]
    logged: string
  }[] = [
    {
      name: 'a fresh start',
      write: (p) => writeFileSync(p, hand(START, FRESH)),
      heartbeat: true,
      carried: ['start plan-1'],
      logged: '',
    },
    {
      name: 'a fresh resume',
      write: (p) => writeFileSync(p, hand(RESUME, FRESH)),
      heartbeat: true,
      carried: ['resume build-1: INTERRUPTED'],
      logged: '',
    },
    {
      name: 'a heartbeat that cancels the run',
      write: (p) => writeFileSync(p, hand(START, FRESH)),
      cancel: true,
      heartbeat: true,
      carried: [],
      logged: 'board-cli: handoff discarded',
    },
    {
      name: 'a claim 60 s old',
      write: (p) => writeFileSync(p, hand(START, STALE)),
      heartbeat: false,
      carried: [],
      logged: '60 s',
    },
    {
      name: 'unparseable JSON',
      write: (p) => writeFileSync(p, '{nope'),
      heartbeat: false,
      carried: [],
      logged: 'parsed',
    },
    {
      name: 'a file that cannot be read',
      write: (p) => mkdirSync(p),
      heartbeat: false,
      carried: [],
      logged: 'read',
    },
    {
      name: 'a cleanup',
      write: (p) => writeFileSync(p, hand(cleanup, FRESH)),
      heartbeat: false,
      carried: [],
      logged: 'cleanup',
    },
  ]
  it.each(rows)('with $name', async (row) => {
    const t = setUp({ fingerprints: [START_CODE], cancel: row.cancel === true ? [RUN.id] : [] })
    row.write(t.handoffPath)
    const stop = new AbortController()
    const run = t.daemon.loop(stop.signal)
    await new Promise((done) => setTimeout(done, 50))
    stop.abort()
    await run
    expect(existsSync(t.handoffPath)).toBe(false)
    expect(t.h.calls.slice(0, row.carried.length)).toEqual(row.carried)
    expect(t.h.calls.length > 0).toBe(row.carried.length > 0)
    expect(t.events.some((e) => e.startsWith('heartbeat'))).toBe(row.heartbeat)
    if (row.heartbeat) expect(t.events[0]).toBe('heartbeat (stages so far: 0)')
    if (row.logged !== '')
      expect(t.log.some((l) => l.startsWith('board-cli: ') && l.includes(row.logged))).toBe(true)
    // In every row, the daemon then claims.
    expect(t.events.filter((e) => e !== 'claim:title').at(-1)).toBe('claim')
  })
})

// AIDP-265 R6: what stops the daemon, on every OS.
describe('watchStop', () => {
  it.each([
    { platform: 'win32', signals: ['SIGINT', 'SIGTERM', 'SIGBREAK'] },
    { platform: 'linux', signals: ['SIGINT', 'SIGTERM'] },
    { platform: 'darwin', signals: ['SIGINT', 'SIGTERM'] },
  ] as const)('AC11: $platform stops on $signals', ({ platform, signals }) => {
    expect(stopSignals(platform)).toEqual(signals)
  })

  it('AC11: a Ctrl-Break stops the daemon on Windows, as a Ctrl-C does', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    const controller = new AbortController()
    const unwatch = watchStop({ platform: 'win32', home, controller })
    try {
      process.emit('SIGBREAK')
      expect(controller.signal.aborted).toBe(true)
    } finally {
      unwatch()
    }
    expect(process.listenerCount('SIGBREAK')).toBe(0)
  })

  it('AC10: a stop request ends the loop within 2 s, and leaves the file to the wrapper', async () => {
    const t = setUp({ fingerprints: [START_CODE] })
    const controller = new AbortController()
    const unwatch = watchStop({
      platform: process.platform,
      home: t.h.home,
      controller,
      pollMs: 100,
    })
    try {
      const run = t.daemon.loop(controller.signal)
      await new Promise((done) => setTimeout(done, 50))
      const asked = Date.now()
      writeFileSync(join(t.h.home, STOP_REQUEST), '')
      await run
      expect(controller.signal.aborted).toBe(true)
      expect(Date.now() - asked).toBeLessThan(2_000)
      expect(existsSync(join(t.h.home, STOP_REQUEST))).toBe(true)
    } finally {
      unwatch()
    }
  })
})

describe('the title lane', () => {
  const TITLE_RUN = {
    ...RUN,
    id: '00000000-0000-4000-8000-0000000000a1',
    kind: 'title' as const,
    spec_version: null,
    spec: null,
    task: { ...RUN.task, description_md: '' },
  }
  const TITLE: Work = { kind: 'start', run: TITLE_RUN }
  const runEnds = (t: ReturnType<typeof setUp>) =>
    t.h.sent
      .filter((e) => e.type === 'run_end')
      .map((e) => ({ outcome: e.payload.outcome, reason: e.payload.reason }))

  it('asks for title runs in one loop and for the other kinds in the other', async () => {
    const t = setUp({ fingerprints: [START_CODE] })
    const stop = new AbortController()
    const run = t.daemon.loop(stop.signal)
    await new Promise((done) => setTimeout(done, 20))
    stop.abort()
    await run
    const kinds = new Set(t.asked.map((k) => JSON.stringify(k)))
    expect(kinds).toEqual(
      new Set([JSON.stringify(['spec', 'delivery']), JSON.stringify(['title', 'rephrase'])]),
    )
  })

  it('carries a title run out to a suggestion', async () => {
    const t = setUp({ fingerprints: [START_CODE], titleClaims: [TITLE] })
    expect(await t.daemon.runTitleOnce(never)).toBe('suggested')
    expect(t.h.calls).toEqual(['start title-1', 'end title-1 ok'])
    expect(runEnds(t)).toEqual([{ outcome: 'suggested', reason: undefined }])
  })

  it('does not hand a title claim on once the code moved: it ends "the runner stopped"', async () => {
    const t = setUp({ fingerprints: [START_CODE, MOVED, MOVED, MOVED], titleClaims: [TITLE] })
    expect(await t.daemon.runTitleOnce(never)).toBe('failed')
    expect(existsSync(t.handoffPath)).toBe(false)
    expect(t.h.calls).toEqual([])
    expect(runEnds(t)).toEqual([{ outcome: 'failed', reason: 'the runner stopped' }])
    expect(t.exits).toEqual([])
  })

  it('ends a title run in flight "the runner stopped" when the daemon stops', async () => {
    const t = setUp({ fingerprints: [START_CODE], titleClaims: [TITLE] })
    const stopping = new AbortController()
    stopping.abort()
    expect(await t.daemon.runTitleOnce(stopping.signal)).toBe('failed')
    expect(runEnds(t)).toEqual([{ outcome: 'failed', reason: 'the runner stopped' }])
  })

  it('sends no claim from either loop once the code moved, and exits 75', async () => {
    const t = setUp({ fingerprints: [START_CODE, MOVED, MOVED, MOVED] })
    const stop = new AbortController()
    await t.daemon.loop(stop.signal)
    expect(t.events.filter((e) => e.startsWith('claim'))).toEqual([])
    expect(t.exits).toEqual([75])
  })

  it('carries out a cleanup that returns after the code moved', async () => {
    const t = setUp({ fingerprints: [START_CODE, MOVED, MOVED, MOVED], titleClaims: [cleanup] })
    expect(await t.daemon.runTitleOnce(never)).toBe('cleaned')
    expect(t.h.gitCalls).toEqual(['remove'])
  })
})

describe('the idle-sleep hold', () => {
  const kindOf = (kind: 'spec' | 'rephrase'): Work => ({
    kind: 'start',
    run: {
      ...RUN,
      id: `00000000-0000-4000-8000-0000000000${kind === 'spec' ? 'b1' : 'b2'}`,
      kind,
      ...(kind === 'rephrase' ? { spec_version: null, spec: null } : {}),
    },
  })
  const ignore = () => undefined
  const rows: {
    name: string
    held: boolean
    script?: Script
    drive: (t: ReturnType<typeof setUp>) => Promise<unknown>
    setUp: Parameters<typeof setUp>[0]
  }[] = [
    {
      name: 'a spec run',
      held: true,
      setUp: { fingerprints: [START_CODE], claims: [kindOf('spec')] },
      drive: (t) => t.daemon.runOnce(never).catch(ignore),
    },
    {
      name: 'a delivery run that ends done',
      held: true,
      setUp: { fingerprints: [START_CODE], claims: [START] },
      drive: (t) => t.daemon.runOnce(never),
    },
    {
      name: 'a delivery run that blocks',
      held: true,
      setUp: {
        fingerprints: [START_CODE],
        claims: [START],
        script: { acts: { 'plan-1': ['fails'] } },
      },
      drive: (t) => t.daemon.runOnce(never),
    },
    {
      name: 'a delivery run whose phases throw',
      held: true,
      setUp: {
        fingerprints: [START_CODE],
        claims: [START],
        script: { phaseThrows: new Error('boom') },
      },
      drive: (t) => t.daemon.runOnce(never).catch(ignore),
    },
    {
      name: 'a delivery run taken over from a handoff file',
      held: true,
      setUp: { fingerprints: [START_CODE] },
      drive: async (t) => {
        writeFileSync(t.handoffPath, JSON.stringify({ work: START, claimed_at: NOW.toISOString() }))
        const stop = new AbortController()
        const loop = t.daemon.loop(stop.signal)
        await new Promise((done) => setTimeout(done, 30))
        stop.abort()
        await loop
      },
    },
    {
      name: 'a title run',
      held: false,
      setUp: {
        fingerprints: [START_CODE],
        titleClaims: [
          {
            kind: 'start',
            run: { ...RUN, id: 'a1', kind: 'title', spec_version: null, spec: null },
          },
        ],
      },
      drive: (t) => t.daemon.runTitleOnce(never).catch(ignore),
    },
    {
      name: 'a rephrase run',
      held: false,
      setUp: { fingerprints: [START_CODE], titleClaims: [kindOf('rephrase')] },
      drive: (t) => t.daemon.runTitleOnce(never).catch(ignore),
    },
    {
      name: 'a cleanup',
      held: false,
      setUp: { fingerprints: [START_CODE], claims: [cleanup] },
      drive: (t) => t.daemon.runOnce(never),
    },
  ]
  it.each(rows)('for $name', async (row) => {
    const t = setUp(row.setUp)
    await row.drive(t)
    if (!row.held) {
      expect(t.hold).toEqual([])
      return
    }
    expect(t.hold.map((h) => h.event)).toEqual(['take', 'release'])
    expect(t.hold[0]?.stages).toBe(0)
    // The release comes after the run's last stage.
    expect(t.hold[1]?.stages).toBe(t.h.calls.length)
  })
})

describe('the one claim loop', () => {
  const ID = (n: number) => `00000000-0000-4000-8000-0000000000e${n}`
  const [A, B, C] = [startOf(ID(1)), startOf(ID(2)), startOf(ID(3))]

  it('carries every claim at once, five of one project and two of another (AC10)', async () => {
    const g = gate()
    const of = (key: string, n: number): Work => ({
      kind: 'start',
      run: { ...RUN, id: ID(n), project: { ...RUN.project, key } },
    })
    const t = setUp({
      fingerprints: [START_CODE],
      claims: [1, 2, 3, 4, 5].map((n) => of('AAA', n)).concat([of('BBB', 6), of('BBB', 7)]),
      gate: g.promise,
    })
    const stop = new AbortController()
    const loop = t.daemon.loop(stop.signal)
    await until(() => t.phaseSeen.now === 7, 'all seven runs to be in their phases')
    stop.abort()
    g.open()
    await loop
    expect(t.phaseSeen.peak).toBe(7)
  })

  it('starts a claim for a run in hand only after the earlier carry ended (AC11)', async () => {
    const g = gate()
    const again = { ...RESUME, run: { ...RESUME.run, id: ID(1) } } as Work
    const t = setUp({
      fingerprints: [START_CODE],
      claims: [A, again],
      config: { heartbeatMs: 20 },
      gate: g.promise,
    })
    const stop = new AbortController()
    const loop = t.daemon.loop(stop.signal)
    await until(() => MAIN_ASKS(t) >= 4, 'the resume to be claimed and more asked for')
    const beats = t.beats.length
    await sleep(80)
    expect(t.hold.map((h) => h.event)).toEqual(['take'])
    expect(t.beats.slice(beats).some((b) => b.runIds.includes(ID(1)))).toBe(true)
    g.open()
    await until(() => t.hold.length === 4, 'both carries to end')
    expect(t.hold.map((h) => h.event)).toEqual(['take', 'release', 'take', 'release'])
    stop.abort()
    await loop
  })

  it('claims no more once the code moved, and exits 75 once after three runs (AC12)', async () => {
    const g = gate()
    let code = START_CODE
    const t = setUp({
      fingerprints: [START_CODE],
      code: () => code,
      claims: [A, B, C],
      gate: g.promise,
    })
    const loop = t.daemon.loop(never)
    await until(() => t.phaseSeen.now === 3, 'the runs to be in their phases')
    code = MOVED
    await sleep(60)
    const asks = t.asked.length
    await sleep(60)
    expect(t.asked.length).toBe(asks)
    expect(t.exits).toEqual([])
    g.open()
    await loop
    expect(t.exits).toEqual([75])
  })

  it('heartbeats and hands on every claim taken after the code moved (AC13)', async () => {
    let t!: ReturnType<typeof setUp>
    t = setUp({
      fingerprints: [START_CODE],
      code: () => (t !== undefined && MAIN_ASKS(t) >= 1 ? MOVED : START_CODE),
      claims: [A],
      config: { heartbeatMs: 20 },
    })
    await t.daemon.loop(never)
    expect(t.phaseSeen.starts).toBe(0)
    expect(t.beats.some((b) => b.runIds.includes(A.kind === 'start' ? A.run.id : ''))).toBe(true)
    const file = JSON.parse(readFileSync(t.handoffPath, 'utf8')) as {
      work: Work
      claimed_at: string
    }[]
    expect(file.map((c) => c.work.run.id)).toEqual([ID(1)])
    for (const claim of file)
      expect(Date.parse(claim.claimed_at)).toBeGreaterThanOrEqual(NOW.getTime())
    expect(t.exits).toEqual([75])
  })

  it('reaches every run with the stop, and ends only after they all did (AC12)', async () => {
    const g = gate()
    const t = setUp({ fingerprints: [START_CODE], claims: [A, B, C], gate: g.promise })
    const stop = new AbortController()
    let ended = false
    const loop = t.daemon.loop(stop.signal).then(() => void (ended = true))
    await until(() => t.phaseSeen.now === 3, 'the runs to be in their phases')
    stop.abort()
    await sleep(60)
    expect(t.phaseSeen.shutdowns.every((signal) => signal?.aborted === true)).toBe(true)
    expect(ended).toBe(false)
    g.open()
    await loop
    expect(ended).toBe(true)
  })
})

describe('handoff files with several claims', () => {
  const FRESH = NOW.toISOString()
  const STALE = new Date(NOW.getTime() - 60_000).toISOString()
  const id = (n: number) => `00000000-0000-4000-8000-00000000f00${n}`
  const claim = (n: number, at: string) => ({ work: startOf(id(n)), claimed_at: at })
  interface Row {
    name: string
    content: string
    carried: number
    logged: string
  }
  const rows: Row[] = [
    {
      name: 'a list of two fresh claims',
      content: JSON.stringify([claim(1, FRESH), claim(2, FRESH)]),
      carried: 2,
      logged: '',
    },
    {
      name: 'the older single object',
      content: JSON.stringify(claim(1, FRESH)),
      carried: 1,
      logged: '',
    },
    {
      name: 'a stale single claim',
      content: JSON.stringify(claim(1, STALE)),
      carried: 0,
      logged: '60 s',
    },
    {
      name: 'a stale and a fresh claim',
      content: JSON.stringify([claim(1, STALE), claim(2, FRESH)]),
      carried: 1,
      logged: '60 s',
    },
    {
      name: 'a list of four fresh claims',
      content: JSON.stringify([1, 2, 3, 4].map((n) => claim(n, FRESH))),
      carried: 4,
      logged: '',
    },
    { name: 'an unparseable file', content: '{nope', carried: 0, logged: 'parsed' },
  ]
  it.each(rows)('carries $carried for $name', async (row) => {
    const g = gate()
    const t = setUp({ fingerprints: [START_CODE], gate: g.promise })
    writeFileSync(t.handoffPath, row.content)
    const stop = new AbortController()
    const loop = t.daemon.loop(stop.signal)
    await sleep(80)
    // Every carried claim is in its phase at once: none waits for another to end.
    expect(t.phaseSeen.now).toBe(row.carried)
    stop.abort()
    g.open()
    await loop
    expect(t.phaseSeen.starts).toBe(row.carried)
    expect(t.phaseSeen.handoffFileThere.every((there) => !there)).toBe(true)
    expect(existsSync(t.handoffPath)).toBe(false)
    if (row.logged !== '')
      expect(t.log.some((l) => l.includes('handoff discarded') && l.includes(row.logged))).toBe(
        true,
      )
  })

  it('claims and starts the other lanes beside a taken-over run', async () => {
    const g = gate()
    const t = setUp({ fingerprints: [START_CODE], gate: g.promise })
    writeFileSync(t.handoffPath, JSON.stringify(claim(1, FRESH)))
    const stop = new AbortController()
    const loop = t.daemon.loop(stop.signal)
    await until(() => t.phaseSeen.now === 1, 'the taken-over run to be in its phase')
    await until(
      () => t.events.includes('claim:title') && t.helpAsked() > 0,
      'the title and help lanes to claim',
    )
    await until(() => MAIN_ASKS(t) > 0, 'the loop to claim beside it')
    stop.abort()
    g.open()
    await loop
  })
})

describe('the help and title lanes beside the claim loop', () => {
  it('carries at most three helps at once and claims titles one at a time (AC17)', async () => {
    const g = gate()
    let open = 0
    let peak = 0
    helpMock.carry.mockImplementation(async () => {
      open += 1
      peak = Math.max(peak, open)
      await g.promise
      open -= 1
    })
    try {
      const t = setUp({
        fingerprints: [START_CODE],
        helpClaims: ['a', 'b', 'c', 'd', 'e'].map((helpId) => ({ id: helpId })),
      })
      const stop = new AbortController()
      const loop = t.daemon.loop(stop.signal)
      await until(() => open === 3, 'three helps in hand')
      await sleep(60)
      expect(peak).toBe(3)
      g.open()
      await sleep(30)
      stop.abort()
      await loop
      expect(peak).toBe(3)
      expect(t.titleOpen.peak).toBe(1)
    } finally {
      const real = await vi.importActual<typeof import('../../src/help.js')>('../../src/help.js')
      helpMock.carry.mockImplementation(real.carryHelp)
    }
  })
})

describe('a run end spooled by an earlier claim', () => {
  const spool = (home: string) => {
    const dir = join(home, 'runs', RUN.id)
    mkdirSync(dir, { recursive: true })
    const mk = (type: string, id: string) =>
      JSON.stringify({
        id,
        run_id: RUN.id,
        phase_id: null,
        ts: NOW.toISOString(),
        type,
        agent: null,
        model: null,
        tool: null,
        target: null,
        status: null,
        duration_ms: null,
        usage: {},
        payload: {},
      })
    writeFileSync(
      join(dir, 'events.ndjson'),
      `${mk('message', 'spooled-message')}\n${mk('run_end', 'spooled-end')}\n`,
    )
  }

  it('is not replayed by a resume claim, the other spooled events are', async () => {
    const t = setUp({ fingerprints: [START_CODE], claims: [RESUME] })
    spool(t.h.home)
    await t.daemon.runOnce(never).catch(() => undefined)
    const ids = t.h.sent.map((e) => e.id)
    expect(ids).toContain('spooled-message')
    expect(ids).not.toContain('spooled-end')
  })

  it('is left for the first send by a start claim', async () => {
    const t = setUp({ fingerprints: [START_CODE], claims: [START] })
    spool(t.h.home)
    await t.daemon.runOnce(never).catch(() => undefined)
    expect(t.h.sent.map((e) => e.id)).toContain('spooled-end')
  })
})
