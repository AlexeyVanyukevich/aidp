import { describe, expect, it } from 'vitest'
import { refusalInTestOutput } from '../../src/test-command.js'

// Lines follow those quoted in AIDP-14's description.
const ROWS = [
  {
    name: 'a session limit line',
    output: "ok\nYou've hit your session limit · resets 4am\n",
    kind: 'usage_limit',
  },
  {
    name: 'a weekly limit line, indented',
    output: "\t You've hit your weekly limit\r\n",
    kind: 'usage_limit',
  },
  {
    name: 'Claude Code’s failed sign-in line',
    output: 'Failed to authenticate: OAuth session expired and could not be refreshed\n',
    kind: 'sign_in',
  },
  {
    name: 'an application’s own sign-in failure, logged by a failing test (constructed)',
    output: 'Failed to authenticate user: invalid token\n',
    kind: null,
  },
  {
    name: 'an application’s sign-in failure with a colon (constructed)',
    output: 'Failed to authenticate: invalid token\n',
    kind: null,
  },
  { name: 'a quoted limit', output: `expected: "You've hit your session limit"`, kind: null },
  { name: 'a mid-line sign-in text', output: 'Error: Failed to authenticate', kind: null },
  { name: 'nothing', output: '', kind: null },
]

describe('refusalInTestOutput', () => {
  it.each(ROWS)('$name', ({ output, kind }) => {
    expect(refusalInTestOutput(output)?.kind ?? null).toBe(kind)
  })
})
