import { describe, expect, it } from 'vitest'
import { classifyRefusal, type Ended, type Refusal } from '../../src/refusal.js'
import { StreamNormalizer } from '../../src/stream/normalize.js'

// Sources: AIDP-14's description, CLI 2.1.287, recorded 2026-10-28 to 2026-11-06; rows marked
// "constructed" were not recorded and follow the fields quoted there.
const FIVE_HOUR_TEXT = "You've hit your session limit · resets 4:30am (Europe/Minsk)"
const allowed = {
  type: 'rate_limit_event',
  rate_limit_info: { status: 'allowed', resetsAt: 1793400000, rateLimitType: 'five_hour' },
}
const rejected = (type: string, resetsAt: number) => ({
  type: 'rate_limit_event',
  rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: type },
})
const result = (fields: object) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  num_turns: 1,
  result: '',
  ...fields,
})
const synthetic = (error: string | undefined, text: string, apiError = true) => ({
  type: 'assistant',
  ...(error === undefined ? {} : { error }),
  is_api_error_message: apiError,
  message: { model: '<synthetic>', content: [{ type: 'text', text }] },
})
const ENDED: Ended = { exitCode: 1, stopped: 'no', interrupted: false, stderrTail: 'stderr text' }

interface Row {
  name: string
  lines: object[]
  ended?: Partial<Ended>
  expected: Refusal | null
}
const refusal = (kind: Refusal['kind'], message: string, rest: Partial<Refusal> = {}): Refusal => ({
  kind,
  message,
  api_status: null,
  window: null,
  resets_at: null,
  ...rest,
})

const ROWS: Row[] = [
  {
    name: 'five-hour refusal, an allowed event before the rejected one (description)',
    lines: [
      allowed,
      rejected('five_hour', 1793410200),
      result({ api_error_status: 429, result: FIVE_HOUR_TEXT }),
    ],
    expected: refusal('usage_limit', FIVE_HOUR_TEXT, {
      api_status: 429,
      window: 'five_hour',
      resets_at: '2026-10-31T01:30:00.000Z',
    }),
  },
  {
    name: 'seven-day refusal (constructed from the description’s row)',
    lines: [
      allowed,
      rejected('seven_day', 1793898000),
      result({ api_error_status: 429, result: 'weekly' }),
    ],
    expected: refusal('usage_limit', 'weekly', {
      api_status: 429,
      window: 'seven_day',
      resets_at: '2026-11-05T17:00:00.000Z',
    }),
  },
  {
    name: '429 with no rejected event (constructed)',
    lines: [allowed, result({ api_error_status: 429, result: 'rate limited' })],
    expected: refusal('usage_limit', 'rate limited', { api_status: 429 }),
  },
  {
    name: 'result text "Failed to authenticate" (description)',
    lines: [
      result({
        result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
      }),
    ],
    expected: refusal(
      'sign_in',
      'Failed to authenticate: OAuth session expired and could not be refreshed',
    ),
  },
  {
    name: 'api_error_status 401 (constructed)',
    lines: [result({ api_error_status: 401, result: 'unauthorized' })],
    expected: refusal('sign_in', 'unauthorized', { api_status: 401 }),
  },
  {
    name: 'synthetic authentication_failed (constructed)',
    lines: [synthetic('authentication_failed', 'Please run /login'), result({ result: '' })],
    expected: refusal('sign_in', 'Please run /login'),
  },
  {
    name: 'synthetic billing_error (constructed)',
    lines: [synthetic('billing_error', 'Credit balance is too low'), result({ result: '' })],
    expected: refusal('billing', 'Credit balance is too low'),
  },
  {
    name: 'overloaded, 529 with terminal_reason api_error (constructed)',
    lines: [result({ api_error_status: 529, terminal_reason: 'api_error', result: 'Overloaded' })],
    expected: refusal('api_error', 'Overloaded', { api_status: 529 }),
  },
  {
    name: 'API error, 500 with terminal_reason api_error (constructed)',
    lines: [result({ api_error_status: 500, terminal_reason: 'api_error', result: 'Internal' })],
    expected: refusal('api_error', 'Internal', { api_status: 500 }),
  },
  {
    name: 'a synthetic api error message and an error result (constructed)',
    lines: [synthetic(undefined, 'API Error: connection reset'), result({ result: '' })],
    expected: refusal('api_error', 'API Error: connection reset'),
  },
  {
    name: 'no result line, the stderr tail is the message',
    lines: [allowed],
    ended: { exitCode: 1 },
    expected: refusal('no_result', 'stderr text'),
  },
  {
    name: 'no result line, stopped by the runner on cancel',
    lines: [],
    ended: { stopped: 'cancelled', interrupted: true },
    expected: null,
  },
  {
    name: 'no result line, stopped by shutdown',
    lines: [],
    ended: { stopped: 'shutdown', interrupted: true },
    expected: null,
  },
  {
    name: 'no result line, stopped by a pause',
    lines: [],
    ended: { stopped: 'paused', interrupted: true },
    expected: null,
  },
  {
    name: 'no result line, interrupt flag set',
    lines: [],
    ended: { interrupted: true },
    expected: null,
  },
  {
    name: 'a refused result of a process the runner stopped',
    lines: [result({ api_error_status: 429, result: 'x' })],
    ended: { stopped: 'cancelled', interrupted: true },
    expected: null,
  },
  {
    name: 'error_max_turns',
    lines: [result({ subtype: 'error_max_turns' })],
    expected: null,
  },
  {
    name: 'error_max_budget_usd',
    lines: [result({ subtype: 'error_max_budget_usd' })],
    expected: null,
  },
  {
    name: 'a session that is gone',
    lines: [result({ subtype: 'error_during_execution', num_turns: 0 })],
    expected: null,
  },
  {
    name: 'an ok result',
    lines: [result({ is_error: false, result: 'done' })],
    ended: { exitCode: 0 },
    expected: null,
  },
  {
    name: 'an ok result after a synthetic api error message (approval note)',
    lines: [
      synthetic(undefined, 'API Error: retried'),
      result({ is_error: false, result: 'done' }),
    ],
    ended: { exitCode: 0 },
    expected: null,
  },
  {
    name: 'any other error result',
    lines: [result({ subtype: 'error_during_execution', num_turns: 3, result: 'boom' })],
    expected: null,
  },
  {
    name: 'a subagent’s synthetic api error message, then an error result (constructed)',
    lines: [
      { ...synthetic(undefined, 'API Error: overloaded'), parent_tool_use_id: 'toolu_1' },
      result({ subtype: 'error_during_execution', num_turns: 3, result: 'boom' }),
    ],
    expected: null,
  },
  {
    name: 'a synthetic api error message recovered from, then an error result (constructed)',
    lines: [
      synthetic(undefined, 'API Error: connection reset'),
      { type: 'assistant', message: { model: 'claude-haiku', content: [{ type: 'text' }] } },
      result({ subtype: 'error_during_execution', num_turns: 3, result: 'boom' }),
    ],
    expected: null,
  },
  {
    name: 'an invalid request, 400 with terminal_reason api_error (constructed)',
    lines: [
      result({ api_error_status: 400, terminal_reason: 'api_error', result: 'Prompt is too long' }),
    ],
    expected: null,
  },
  {
    name: 'a synthetic api error message and a 413 result (constructed)',
    lines: [
      synthetic(undefined, 'API Error: 413 request too large'),
      result({ api_error_status: 413, result: '' }),
    ],
    expected: null,
  },
]

describe('classifyRefusal', () => {
  it.each(ROWS)('$name', ({ lines, ended, expected }) => {
    const stream = new StreamNormalizer({ runId: 'r', phaseId: 'p', agent: 'builder' })
    for (const line of lines) stream.push(line)
    expect(classifyRefusal(stream, { ...ENDED, ...ended })).toEqual(expected)
  })
})
