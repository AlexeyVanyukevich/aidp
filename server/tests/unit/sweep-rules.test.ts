import { describe, expect, it } from 'vitest'
import { resumeDue, sweepDecisions, type SweepInput } from '../../src/modules/runs/sweep-rules.js'

const now = new Date('2026-10-20T12:00:00Z')
const ago = (ms: number) => new Date(now.getTime() - ms)
const S = 1_000
const MIN = 60 * S
const H = 60 * MIN
const running = (silentMs: number) => ({
  id: 'run',
  status: 'running' as const,
  lastHeartbeatAt: ago(silentMs),
})
const open = (ageMs: number) => ({ id: 'approval', status: 'open' as const, createdAt: ago(ageMs) })

describe('sweepDecisions', () => {
  it.each<[string, Partial<SweepInput>, ReturnType<typeof sweepDecisions>]>([
    ['the first tick only arms', { lastTick: null, runs: [running(5 * MIN)] }, { rearm: true }],
    [
      'a run silent 89 s is not lost',
      { runs: [running(89 * S)] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'a run silent exactly 90 s is not lost yet',
      { runs: [running(90 * S)] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'a run silent 91 s is lost',
      { runs: [running(91 * S)] },
      { rearm: false, lost: ['run'], expired: [], lostHelps: [] },
    ],
    [
      'a paused run holds no runner, however long it waits',
      { runs: [{ id: 'run', status: 'paused', lastHeartbeatAt: ago(5 * H) }] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'after a sleep, the runner gets a full window first',
      { lastTick: ago(10 * MIN), runs: [running(10 * MIN)] },
      { rearm: true },
    ],
    [
      'a gap just under two intervals is no sleep',
      { lastTick: ago(119 * S), runs: [running(3 * MIN)] },
      { rearm: false, lost: ['run'], expired: [], lostHelps: [] },
    ],
    [
      'an approval at 47 h 59 m stays open',
      { approvals: [open(47 * H + 59 * MIN)] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'an approval at 48 h expires',
      { approvals: [open(48 * H)] },
      { rearm: false, lost: [], expired: ['approval'], lostHelps: [] },
    ],
    [
      'an answered approval never expires',
      { approvals: [{ id: 'approval', status: 'answered', createdAt: ago(50 * H) }] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'a help silent 91 s is lost',
      { helps: [{ id: 'help', status: 'running', lastHeartbeatAt: ago(91 * S) }] },
      { rearm: false, lost: [], expired: [], lostHelps: ['help'] },
    ],
    [
      'a help silent exactly 90 s is not lost yet',
      { helps: [{ id: 'help', status: 'running', lastHeartbeatAt: ago(90 * S) }] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'a help that already ended is never lost',
      { helps: [{ id: 'help', status: 'succeeded', lastHeartbeatAt: ago(10 * MIN) }] },
      { rearm: false, lost: [], expired: [], lostHelps: [] },
    ],
    [
      'after a sleep, expiry waits a tick too',
      { lastTick: ago(10 * MIN), approvals: [open(49 * H)] },
      { rearm: true },
    ],
  ])('%s', (_name, input, expected) => {
    expect(
      sweepDecisions({
        now,
        lastTick: ago(60 * S),
        intervalMs: 60 * S,
        runs: [],
        approvals: [],
        helps: [],
        ...input,
      }),
    ).toEqual(expected)
  })
})

describe('resumeDue', () => {
  const blocked = (id: string, after: number | null) => ({
    id,
    status: 'blocked' as const,
    resumesAt: after === null ? null : new Date(now.getTime() + after),
  })
  it.each([
    ['a block due in 1 s is not due', [blocked('a', S)], []],
    ['a block due now is due', [blocked('a', 0)], ['a']],
    ['a block due 1 h ago is due', [blocked('a', -H)], ['a']],
    ['a block with no resumes_at is never due', [blocked('a', null)], []],
    [
      'a run that is not blocked is never due',
      [{ ...blocked('a', -H), status: 'running' as const }],
      [],
    ],
    ['only the due ones', [blocked('a', -S), blocked('b', S), blocked('c', 0)], ['a', 'c']],
  ])('%s', (_name, runs, expected) => {
    expect(resumeDue(runs, now)).toEqual(expected)
  })
})
