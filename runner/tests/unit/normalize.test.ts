import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { StreamNormalizer } from '../../src/stream/normalize.js'

const u = (input: number, output: number, cr = 0, cw = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cr,
  cache_creation_input_tokens: cw,
})
const start = (model: string, usage: object, parent: string | null = null) => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  event: { type: 'message_start', message: { id: 'm', model, usage } },
})
const delta = (usage: object, parent: string | null = null) => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  event: { type: 'message_delta', usage },
})
const result = (modelUsage: Record<string, object>, cost = 0) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  total_cost_usd: cost,
  modelUsage,
})
const mu = (i: number, o: number, cr = 0, cw = 0, costUSD = 0) => ({
  inputTokens: i,
  outputTokens: o,
  cacheReadInputTokens: cr,
  cacheCreationInputTokens: cw,
  costUSD,
})

function run(lines: object[]) {
  const n = new StreamNormalizer({ runId: 'r', phaseId: 'p', agent: 'planner' })
  const events = lines.flatMap((l) => n.push(l))
  return { n, events: [...events, ...n.finish()] }
}

describe('StreamNormalizer', () => {
  it('takes a message’s output from its delta, not its start', () => {
    const { events } = run([start('m', u(10, 2, 100, 5)), delta(u(10, 250, 100, 5))])
    expect(events[0]).toMatchObject({
      type: 'message',
      agent: 'planner',
      model: 'm',
      usage: { input: 10, output: 250, cache_read: 100, cache_write: 5, cache_write_5m: 0 },
    })
  })

  it('never reads usage from assistant events', () => {
    const assistant = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm', model: 'm', usage: u(10, 4), content: [{ type: 'text', text: 'x' }] },
    }
    expect(run([assistant, assistant]).events).toEqual([])
  })

  it('names a synchronous subagent after its type', () => {
    const user = {
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] },
      tool_use_result: {
        status: 'completed',
        agentId: 'a1',
        agentType: 'explorer',
        resolvedModel: 'h',
        usage: u(2000, 60),
      },
    }
    expect(run([user]).events[0]).toMatchObject({
      agent: 'explorer',
      model: 'h',
      usage: { input: 2000, output: 60 },
      payload: { subagent_id: 'a1', tool_use_id: 'toolu_1' },
    })
  })

  it('leaves a background subagent to the remainder, since it reports no usage', () => {
    const user = {
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [] },
      tool_use_result: { status: 'async_launched', agentId: 'a1' },
    }
    const { events } = run([user, result({ h: mu(500, 20) })])
    expect(events).toEqual([
      expect.objectContaining({
        agent: 'claude-code',
        model: 'h',
        usage: { input: 500, output: 20, cache_read: 0, cache_write: 0, cache_write_5m: 0 },
        payload: { unattributed: true },
      }),
    ])
  })

  it('uses the last result of a process, which is cumulative', () => {
    const { n, events } = run([
      result({ m: mu(10, 1, 0, 0, 0.01) }, 0.01),
      result({ m: mu(30, 3, 0, 0, 0.03) }, 0.03),
    ])
    expect(n.result?.totalCostUsd).toBe(0.03)
    expect(events[0]?.usage).toEqual({
      input: 30,
      output: 3,
      cache_read: 0,
      cache_write: 0,
      cache_write_5m: 0,
    })
  })

  it('writes no remainder when everything was attributed', () => {
    const { events } = run([start('m', u(10, 1)), delta(u(10, 5)), result({ m: mu(10, 5) })])
    expect(events.filter((e) => e.agent === 'claude-code')).toEqual([])
  })

  // R3: the part of `cache_write` written at the five-minute rate.
  const cc = (m5: number, h1: number) => ({
    ephemeral_5m_input_tokens: m5,
    ephemeral_1h_input_tokens: h1,
  })
  const agentResult = (usage: object) => ({
    type: 'user',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] },
    tool_use_result: {
      status: 'completed',
      agentId: 'a1',
      agentType: 'explorer',
      resolvedModel: 'h',
      usage,
    },
  })
  const fiveMinuteRows: { name: string; lines: object[]; agent: string; expected: number }[] = [
    {
      name: 'the start’s breakdown, with the delta’s total',
      lines: [
        start('m', { ...u(10, 1, 0, 1000), cache_creation: cc(100, 900) }),
        delta(u(10, 5, 0, 1000)),
      ],
      agent: 'planner',
      expected: 100,
    },
    {
      name: 'the delta’s top-level breakdown',
      lines: [
        start('m', u(10, 1, 0, 1000)),
        delta({ ...u(10, 5, 0, 1000), cache_creation: cc(300, 700) }),
      ],
      agent: 'planner',
      expected: 300,
    },
    {
      name: 'a breakdown only in iterations, summed',
      lines: [
        start('m', u(10, 1, 0, 1000)),
        delta({
          ...u(10, 5, 0, 1000),
          iterations: [{ cache_creation: cc(200, 100) }, { cache_creation: cc(300, 400) }],
        }),
      ],
      agent: 'planner',
      expected: 500,
    },
    {
      name: 'a breakdown only in the start',
      lines: [
        start('m', { ...u(10, 1, 0, 1000), cache_creation: cc(1000, 0) }),
        delta(u(10, 5, 0, 1000)),
      ],
      agent: 'planner',
      expected: 1000,
    },
    {
      name: 'no breakdown anywhere',
      lines: [start('m', u(10, 1, 0, 1000)), delta(u(10, 5, 0, 1000))],
      agent: 'planner',
      expected: 0,
    },
    {
      name: 'a breakdown above cache_write, clamped',
      lines: [
        start('m', u(10, 1, 0, 50)),
        delta({ ...u(10, 5, 0, 50), cache_creation: cc(80, 0) }),
      ],
      agent: 'planner',
      expected: 50,
    },
    {
      name: 'a synchronous subagent’s result with a breakdown',
      lines: [agentResult({ ...u(2000, 60, 0, 400), cache_creation: cc(150, 250) })],
      agent: 'explorer',
      expected: 150,
    },
    {
      name: 'the remainder event',
      lines: [result({ m: mu(10, 5, 0, 70) })],
      agent: 'claude-code',
      expected: 0,
    },
  ]
  it.each(fiveMinuteRows)('counts cache_write_5m from $name', ({ lines, agent, expected }) => {
    const event = run(lines).events.find((e) => e.agent === agent)
    expect(event?.usage.cache_write_5m).toBe(expected)
  })

  it('reads the session id from the init line', () => {
    const { n } = run([{ type: 'system', subtype: 'init', session_id: 's-1', model: 'm' }])
    expect(n.sessionId).toBe('s-1')
  })

  const CHAIN_INIT = JSON.parse(
    readFileSync(new URL('../fixtures/stream/chain-1.ndjson', import.meta.url), 'utf8').split(
      '\n',
    )[0] ?? '',
  ) as object
  const VERSION_ROWS: { name: string; lines: object[]; version: string | null }[] = [
    { name: 'before any line', lines: [], version: null },
    { name: 'the recorded init line', lines: [CHAIN_INIT], version: '2.1.287' },
    {
      name: 'an init line with a numeric version',
      lines: [{ type: 'system', subtype: 'init', claude_code_version: 2 }],
      version: null,
    },
    {
      name: 'an init line with no version',
      lines: [{ type: 'system', subtype: 'init', session_id: 's' }],
      version: null,
    },
  ]
  it.each(VERSION_ROWS)('reads the Claude Code version: $name', ({ lines, version }) => {
    expect(run(lines).n.version).toBe(version)
  })

  it('ignores stream events that belong to a subagent', () => {
    expect(run([start('m', u(1, 1), 'toolu_9'), delta(u(1, 9), 'toolu_9')]).events).toEqual([])
  })
})

describe('StreamNormalizer, refusal fields', () => {
  const ROWS = [
    {
      name: 'keeps the last rejected rate limit event, and ignores an allowed one',
      lines: [
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 10, rateLimitType: 'five_hour' },
        },
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 20, rateLimitType: 'seven_day' },
        },
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed', resetsAt: 30, rateLimitType: 'five_hour' },
        },
      ],
      expected: { rejected: { window: 'seven_day', resetsAt: 20 }, synthetic: null },
    },
    {
      name: 'keeps a synthetic assistant message with its error and text',
      lines: [
        {
          type: 'assistant',
          error: 'billing_error',
          is_api_error_message: true,
          message: { model: '<synthetic>', content: [{ type: 'text', text: 'No credit' }] },
        },
      ],
      expected: {
        rejected: null,
        synthetic: { error: 'billing_error', apiError: true, text: 'No credit' },
      },
    },
    {
      name: 'ignores an ordinary assistant message',
      lines: [
        { type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: 'x' }] } },
      ],
      expected: { rejected: null, synthetic: null },
    },
  ]
  it.each(ROWS)('$name', ({ lines, expected }) => {
    const { n } = run(lines)
    expect({ rejected: n.rejected, synthetic: n.synthetic }).toEqual(expected)
  })

  it('keeps the result’s api_error_status and terminal_reason', () => {
    const { n } = run([
      {
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'x',
        api_error_status: 529,
        terminal_reason: 'api_error',
      },
    ])
    expect(n.result).toMatchObject({ apiErrorStatus: 529, terminalReason: 'api_error' })
  })
})

const stopDelta = (usage: object, stop: string | null) => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event: { type: 'message_delta', delta: { stop_reason: stop }, usage },
})
const said = (text: string, parent: string | null = null, model = 'm') => ({
  type: 'assistant',
  parent_tool_use_id: parent,
  message: { id: 'a', model, content: [{ type: 'text', text }] },
})
const subagent = {
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 'tu' }] },
  tool_use_result: { agentType: 'helper', agentId: 'h', usage: u(900_000, 5, 900_000, 900_000) },
}

interface LastRow {
  name: string
  lines: object[]
  last: { context: number; stopReason: string | null } | null
  text: string | null
}
const LAST_ROWS: LastRow[] = [
  { name: 'no message yet', lines: [said('hello')], last: null, text: 'hello' },
  {
    name: 'a message with tool_use',
    lines: [start('m', u(1, 1)), stopDelta(u(10, 250, 100, 5), 'tool_use')],
    last: { context: 115, stopReason: 'tool_use' },
    text: null,
  },
  {
    name: 'the last of two messages, end_turn',
    lines: [
      start('m', u(1, 1)),
      stopDelta(u(10, 250, 100, 5), 'tool_use'),
      start('m', u(1, 1)),
      stopDelta(u(20, 9, 200, 0), 'end_turn'),
    ],
    last: { context: 220, stopReason: 'end_turn' },
    text: null,
  },
  {
    name: 'a delta with no stop_reason',
    lines: [start('m', u(1, 1)), stopDelta(u(10, 1), null), start('m', u(1, 1)), delta(u(7, 1))],
    last: { context: 7, stopReason: null },
    text: null,
  },
  {
    name: 'a subagent’s usage, delta and text do not count',
    lines: [
      start('m', u(1, 1)),
      stopDelta(u(10, 1, 100), 'tool_use'),
      said('main text'),
      subagent,
      start('s', u(5, 1), 'tu'),
      { ...stopDelta(u(500_000, 1), 'end_turn'), parent_tool_use_id: 'tu' },
      said('subagent text', 'tu'),
    ],
    last: { context: 110, stopReason: 'tool_use' },
    text: 'main text',
  },
  {
    name: 'a synthetic message does not count as text',
    lines: [said('first'), said('refused', null, '<synthetic>')],
    last: null,
    text: 'first',
  },
  {
    name: 'the last ordinary text wins; an empty one is skipped',
    lines: [said('one'), said('two'), said('')],
    last: null,
    text: 'two',
  },
]

describe('the last message the normalizer saw', () => {
  it.each(LAST_ROWS)('$name', ({ lines, last, text }) => {
    const { n } = run(lines)
    expect(n.lastMessage).toEqual(last)
    expect(n.lastText).toBe(text)
  })
})
