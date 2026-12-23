import { describe, expect, it } from 'vitest'
import {
  summarizeCosts,
  type CostEvent,
  type CostPhase,
} from '../../src/modules/costs/summarize.js'
import type { PriceRow } from '../../src/modules/costs/pricing.js'

const PRICES: PriceRow[] = [
  {
    model: 'big',
    effectiveFrom: '2026-01-01',
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 20,
    cacheWrite5m: 12.5,
  },
  {
    model: 'small',
    effectiveFrom: '2026-01-01',
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: 2,
    cacheWrite5m: 1.25,
  },
]
const TS = new Date('2026-10-11T10:00:00Z')
const usage = (input: number, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite5m = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cacheWrite5m,
})

const PHASES: CostPhase[] = [
  { id: 'p1', name: 'plan', attempt: 1, reportedCost: { big: 10 } },
  { id: 'p2', name: 'build', attempt: 1, reportedCost: { big: 5, small: 1 } },
]
const EVENTS: CostEvent[] = [
  { phaseId: 'p1', agent: 'planner', model: 'big', ts: TS, usage: usage(1e6) }, // $10
  { phaseId: 'p2', agent: 'builder', model: 'big', ts: TS, usage: usage(0, 100_000) }, // $5
  { phaseId: 'p2', agent: 'explorer', model: 'small', ts: TS, usage: usage(0, 0, 1e6) }, // $0.1
  { phaseId: 'p2', agent: 'claude-code', model: 'small', ts: TS, usage: usage(900_000) }, // $0.9
  { phaseId: 'p2', agent: 'runner', model: null, ts: TS, usage: usage(0) }, // a tool call
]

describe('summarizeCosts', () => {
  const summary = summarizeCosts({ events: EVENTS, phases: PHASES, prices: PRICES })

  it('totals every counter and the dollars', () => {
    expect(summary.totals.usage).toEqual(usage(1_900_000, 100_000, 1_000_000, 0))
    expect(summary.totals.usd).toBeCloseTo(16, 10)
  })

  it('splits by phase and compares each with what Claude Code reported', () => {
    expect(summary.byPhase).toEqual([
      expect.objectContaining({
        phaseId: 'p1',
        usd: 10,
        reportedUsd: 10,
        drift: 0,
        flagged: false,
      }),
      expect.objectContaining({ phaseId: 'p2', reportedUsd: 6, flagged: false }),
    ])
    // 5 + 0.1 + 0.9 in floating point: equal to 6 to ten places, not exactly.
    expect(summary.byPhase[1]?.usd).toBeCloseTo(6, 10)
    expect(summary.byPhase[1]?.drift).toBeCloseTo(0, 10)
  })

  it('splits by agent and by model, largest first', () => {
    expect(summary.byAgent.map((line) => line.agent)).toEqual([
      'planner',
      'builder',
      'claude-code',
      'explorer',
    ])
    expect(summary.byModel.map((line) => line.model)).toEqual(['big', 'small'])
  })

  it('reports the cache hit ratio as cache reads over all input', () => {
    expect(summary.cacheHitRatio).toBeCloseTo(1_000_000 / 2_900_000, 10)
  })

  it.each([
    ['just under the limit', 10 * 1.019, false],
    ['just over the limit', 10 * 1.021, true],
    ['under by more than the limit', 10 * 0.97, true],
  ])('flags a phase whose drift is %s', (_name, reported, flagged) => {
    const result = summarizeCosts({
      events: [EVENTS[0]!],
      phases: [{ ...PHASES[0]!, reportedCost: { big: reported } }],
      prices: PRICES,
    })
    expect(result.byPhase[0]?.flagged).toBe(flagged)
  })

  // R6: a phase priced with five-minute writes, whose reported cost is that figure, is not flagged.
  it.each([
    ['equal to the five-minute figure', 0.5 * 12.5 + 0.5 * 20, false],
    ['equal to the all-one-hour figure', 20, true],
  ])('prices five-minute writes at their rate: reported %s', (_name, reported, flagged) => {
    const result = summarizeCosts({
      events: [{ ...EVENTS[0]!, usage: usage(0, 0, 0, 1e6, 5e5) }],
      phases: [{ ...PHASES[0]!, reportedCost: { big: reported } }],
      prices: PRICES,
    })
    expect(result.byPhase[0]?.usd).toBeCloseTo(0.5 * 12.5 + 0.5 * 20, 10)
    expect(result.byPhase[0]?.flagged).toBe(flagged)
  })

  it('names a model with no price and leaves its phase uncompared', () => {
    const result = summarizeCosts({
      events: [{ ...EVENTS[0]!, model: 'new-model' }],
      phases: [PHASES[0]!],
      prices: PRICES,
    })
    expect(result.missingPrices).toEqual(['new-model'])
    expect(result.byPhase[0]).toMatchObject({ usd: 0, drift: null, flagged: false })
  })

  // A phase_start carries the configured alias (`sonnet`) and no usage; found by the first
  // smoke run, 2026-10-18.
  it('takes no model from an event that used no tokens', () => {
    const result = summarizeCosts({
      events: [
        EVENTS[0]!,
        { phaseId: 'p1', agent: 'planner', model: 'sonnet', ts: TS, usage: usage(0) },
      ],
      phases: [PHASES[0]!],
      prices: PRICES,
    })
    expect(result.missingPrices).toEqual([])
    expect(result.byModel.map((line) => line.model)).toEqual(['big'])
    expect(result.byPhase[0]?.flagged).toBe(false)
  })

  it('has no ratio and no phases for an empty run', () => {
    const result = summarizeCosts({ events: [], phases: [], prices: PRICES })
    expect(result.cacheHitRatio).toBeNull()
    expect(result.totals.usd).toBe(0)
  })
})

describe('phases a stopped process interrupted', () => {
  // Built 50% off what Claude Code reported: enough to flag a phase that was not interrupted.
  const phase = (interrupted: boolean): CostPhase => ({
    id: 'p',
    name: 'build',
    attempt: 1,
    reportedCost: { big: 20 },
    interrupted,
  })
  const events: CostEvent[] = [
    { phaseId: 'p', agent: 'builder', model: 'big', ts: TS, usage: usage(1e6) },
  ]

  it.each([
    { interrupted: false, drift: 0.5, flagged: true },
    { interrupted: true, drift: null, flagged: false },
  ])(
    'compares the phase only when not interrupted: $interrupted',
    ({ interrupted, drift, flagged }) => {
      const [line] = summarizeCosts({
        events,
        phases: [phase(interrupted)],
        prices: PRICES,
      }).byPhase
      expect(line).toMatchObject({ drift, flagged, interrupted })
    },
  )

  it.each([
    { cut: true, expected: true },
    { cut: undefined, expected: false },
  ])('says when a phase holds a message cut off mid-reply: $cut', ({ cut, expected }) => {
    const [line] = summarizeCosts({
      events: [{ ...events[0]!, ...(cut === undefined ? {} : { cut }) }],
      phases: [phase(true)],
      prices: PRICES,
    }).byPhase
    expect(line?.cut).toBe(expected)
  })

  it('names the run a phase belongs to', () => {
    const run = { kind: 'delivery', number: 2 }
    const phases: CostPhase[] = [{ id: 'h', name: 'help', attempt: 1, reportedCost: null, run }]
    const result = summarizeCosts({ events: [], phases, prices: PRICES })
    expect(result.byPhase[0]?.run).toEqual(run)
  })
})
