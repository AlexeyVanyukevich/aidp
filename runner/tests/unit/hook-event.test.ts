import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hookToEvent, pausedBy, savedBy } from '../../src/hooks/hook-event.js'

const ctx = { runId: 'r', phaseId: 'p', agent: 'builder' }

const FIXTURE = JSON.parse(
  readFileSync(new URL('../fixtures/post-tool-use-failure-bash.json', import.meta.url), 'utf8'),
) as Record<string, unknown>

describe('hookToEvent for PostToolUseFailure', () => {
  const failure = (over: Record<string, unknown>) => ({ ...FIXTURE, ...over })
  const { error: _error, ...NO_ERROR } = FIXTURE
  const read = { tool_name: 'Read', tool_input: { file_path: 'x' }, error: 'File does not exist.' }
  it.each([
    {
      name: 'the input captured from Claude Code 2.1.287',
      phase: 'build',
      input: FIXTURE,
      tail: FIXTURE.error as string,
      target: 'echo OUTLINE_STDOUT; echo ERRLINE_STDERR >&2; exit 1',
      tool: 'Bash',
    },
    {
      name: 'an error of 70,000 characters',
      phase: 'build',
      input: failure({ error: `${'a'.repeat(4_464)}${'b'.repeat(65_536)}` }),
      tail: 'b'.repeat(65_536),
      tool: 'Bash',
    },
    { name: 'no error string', phase: 'build', input: NO_ERROR, tail: '', tool: 'Bash' },
    {
      name: 'a Bash call in Verify',
      phase: 'verify',
      input: FIXTURE,
      tail: undefined,
      tool: 'Bash',
    },
    { name: 'a Read call in Build', phase: 'build', input: read, tail: undefined, tool: 'Read' },
    {
      name: 'an interrupt',
      phase: 'build',
      input: failure({ is_interrupt: true }),
      tail: FIXTURE.error as string,
      tool: 'Bash',
    },
  ])('records $name as a failed tool call', ({ phase, input, tail, tool, target }) => {
    const event = hookToEvent('PostToolUseFailure', input, { ...ctx, phase })
    expect(event).toMatchObject({
      type: 'tool_call',
      agent: 'builder',
      tool,
      status: 'error',
      ...(target === undefined ? {} : { target }),
    })
    if (tail === undefined) expect(event.payload).not.toHaveProperty('output_tail')
    else expect(event.payload).toMatchObject({ output_tail: tail })
  })
})

describe('hookToEvent', () => {
  it.each([
    [
      'an edit',
      {
        tool_name: 'Edit',
        tool_input: { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' },
        tool_response: {},
      },
      { tool: 'Edit', target: 'src/a.ts', status: 'ok' },
    ],
    [
      'a command',
      { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: '' } },
      { tool: 'Bash', target: 'npm test', status: 'ok' },
    ],
    [
      'a search',
      { tool_name: 'Grep', tool_input: { pattern: 'retry' }, tool_response: {} },
      { tool: 'Grep', target: 'retry', status: 'ok' },
    ],
    [
      'a failed tool',
      { tool_name: 'Bash', tool_input: { command: 'false' }, tool_response: { is_error: true } },
      { status: 'error' },
    ],
    [
      'a long command, cut to 200 characters',
      { tool_name: 'Bash', tool_input: { command: 'x'.repeat(500) }, tool_response: {} },
      { target: 'x'.repeat(200) },
    ],
  ])('records %s as a tool call', (_name, input, expected) => {
    expect(hookToEvent('PostToolUse', input, ctx)).toMatchObject({
      type: 'tool_call',
      agent: 'builder',
      phase_id: 'p',
      ...expected,
    })
  })

  const bash = (tool_response: Record<string, unknown>, tool_name = 'Bash') => ({
    tool_name,
    tool_input: { command: 'npm test' },
    tool_response,
  })
  const LONG = `${'a'.repeat(4_464)}${'b'.repeat(65_536)}`
  it.each([
    ['stdout and stderr in a Build', 'build', bash({ stdout: 'out', stderr: 'err' }), 'out\nerr'],
    ['empty stderr', 'build', bash({ stdout: 'out', stderr: '' }), 'out'],
    ['no stderr', 'build', bash({ stdout: 'out' }), 'out'],
    [
      '70,000 characters of output',
      'build',
      bash({ stdout: LONG, stderr: '' }),
      'b'.repeat(65_536),
    ],
    ['a Bash call in Verify', 'verify', bash({ stdout: 'out' }), undefined],
    ['an Edit call in Build', 'build', bash({ stdout: 'out' }, 'Edit'), undefined],
  ])('gives %s the output tail %j', (_name, phase, input, tail) => {
    const payload = hookToEvent('PostToolUse', input, { ...ctx, phase }).payload
    if (tail === undefined) expect(payload).not.toHaveProperty('output_tail')
    else expect(payload).toMatchObject({ output_tail: tail, tool_use_id: null })
  })

  it('records a subagent under its own type', () => {
    expect(
      hookToEvent('SubagentStart', { agent_id: 'a1', agent_type: 'explorer' }, ctx),
    ).toMatchObject({
      type: 'subagent_start',
      agent: 'explorer',
      payload: { agent_id: 'a1' },
    })
    expect(hookToEvent('SubagentStop', { agent_id: 'a1', agent_type: 'explorer' }, ctx).type).toBe(
      'subagent_stop',
    )
  })

  it('keeps no more than 4 KiB of a tool’s input', () => {
    const event = hookToEvent(
      'PostToolUse',
      {
        tool_name: 'Write',
        tool_input: { file_path: 'a', content: 'y'.repeat(10_000) },
        tool_response: {},
      },
      ctx,
    )
    expect(JSON.stringify(event.payload).length).toBeLessThan(4_200)
  })
})

// The hook's input as Claude Code 2.1.287 sent it for an MCP tool (slice 2 spec, §3, fact 6).
describe('pausedBy', () => {
  const PAUSED =
    'Paused: the owner will answer on the board, and the answer will arrive as your next message. End your turn now.'
  const call = (tool_name: string, tool_response: unknown) => ({
    hook_event_name: 'PostToolUse',
    tool_name,
    tool_input: { question: 'Which?' },
    tool_response,
  })
  it.each([
    [
      'the board’s answer to request_approval',
      call('mcp__board__request_approval', [{ type: 'text', text: PAUSED }]),
      true,
    ],
    [
      'a refusal of request_approval',
      call('mcp__board__request_approval', [
        { type: 'text', text: 'This run is already waiting for an answer. End your turn now.' },
      ]),
      false,
    ],
    ['an error response', call('mcp__board__request_approval', { is_error: true }), false],
    ['another board tool', call('mcp__board__log_step', [{ type: 'text', text: PAUSED }]), false],
    ['a built-in tool', call('Read', 'Paused: no'), false],
  ])('%s', (_name, input, paused) => {
    expect(pausedBy(input)).toBe(paused)
  })
})

describe('savedBy', () => {
  const call = (tool_name: string, tool_response: unknown) => ({
    hook_event_name: 'PostToolUse',
    tool_name,
    tool_input: { option_id: 'b' },
    tool_response,
  })
  const text = (value: string) => [{ type: 'text', text: value }]
  it.each([
    [
      'the board’s success answer to save_help_result',
      call('mcp__board__save_help_result', text('Saved. End your turn now.')),
      true,
    ],
    [
      'a refused save',
      call('mcp__board__save_help_result', [
        { type: 'text', text: 'option_id: not one of the options. Fix it and save again.' },
      ]),
      false,
    ],
    [
      'a stale save',
      call(
        'mcp__board__save_help_result',
        text('This decision is no longer offered; nothing was saved. End your turn now.'),
      ),
      false,
    ],
    ['another board tool answering Saved.', call('mcp__board__save_plan', text('Saved.')), false],
  ])('%s', (_name, input, saved) => {
    expect(savedBy(input)).toBe(saved)
  })
})
