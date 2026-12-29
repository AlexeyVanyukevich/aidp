import { describe, expect, it } from 'vitest'
import { IGNORED_TOKEN_LINE, sideFailureReason } from '../../src/daemon.js'
import { SIGN_IN_COMMAND } from '../../src/claude-env.js'
import { StartFailure } from '../../src/phases/process.js'

describe('the ignored-token line (AC20)', () => {
  it('names the variable, says ignored and points at Claude accounts', () => {
    expect(IGNORED_TOKEN_LINE).toContain('BOARD_CLAUDE_TOKEN')
    expect(IGNORED_TOKEN_LINE).toContain('ignored')
    expect(IGNORED_TOKEN_LINE).toContain('Claude accounts')
  })
})

describe('the reason a side run fails with (AC9)', () => {
  it('is the sign-in sentence for a sign-in start failure, else the fixed text', () => {
    expect(sideFailureReason(new StartFailure(SIGN_IN_COMMAND, 'choose one'), 'fixed')).toBe(
      'choose one',
    )
    expect(sideFailureReason(new StartFailure('claude', 'nope'), 'fixed')).toBe('fixed')
    expect(sideFailureReason(new Error('x'), 'fixed')).toBe('fixed')
  })
})
