import { describe, expect, it } from 'vitest'
import type { RunWork, Work } from '../../src/contract.js'
import { suggestTitle } from '../../src/titling.js'
import { RUN, harness } from './run-harness.js'

const TITLE_RUN: RunWork = { ...RUN, kind: 'title', spec_version: null, spec: null }
const START: Extract<Work, { kind: 'start' }> = { kind: 'start', run: TITLE_RUN }

describe('a refused title run (AIDP-14)', () => {
  it('AC13: fails at once, its reason naming the message and the reset time, and never resumes', async () => {
    const h = harness({
      refusals: {
        'title-1': [
          {
            kind: 'usage_limit',
            message: "You've hit your session limit",
            api_status: 429,
            window: 'five_hour',
            resets_at: '2026-10-31T01:30:00.000Z',
          },
        ],
      },
    })
    expect(await suggestTitle(START, h.deps)).toBe('failed')
    const reason = String(h.runEnd()?.payload.reason)
    expect(reason).toContain("You've hit your session limit")
    expect(reason).toContain('2026-10-31T01:30:00.000Z')
    expect(h.calls.some((c) => c.startsWith('resume'))).toBe(false)
  })

  it('names a refusal with no reset time by its kind and message alone', async () => {
    const h = harness({
      refusals: {
        'title-1': [
          {
            kind: 'sign_in',
            message: 'Failed to authenticate',
            api_status: 401,
            window: null,
            resets_at: null,
          },
        ],
      },
    })
    expect(await suggestTitle(START, h.deps)).toBe('failed')
    expect(String(h.runEnd()?.payload.reason)).toBe(
      'the title run was refused: sign_in: Failed to authenticate',
    )
  })
})
