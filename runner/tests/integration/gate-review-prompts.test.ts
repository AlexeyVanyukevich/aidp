import { describe, expect, it } from 'vitest'
import { runPromptHook } from './prompt-hook.js'

/**
 * Which prompts the gate-review hook answers, recorded from the Python hook it replaced
 * (AIDP-268) and kept unchanged since. Every row is ASCII but "reviewé", whose answer does not
 * depend on how Python decodes stdin.
 */
const PROMPTS: { prompt: string; matches: boolean }[] = [
  ...[
    'review',
    'Review AIDP-268',
    'REVIEW',
    'rreview',
    're-review',
    'reeview',
    'verify',
    'vrify',
    'aidp-268 review',
    'AIDP-268, AIDP-12 review',
    'aidp review',
    'chr review',
    'zlc review',
    'zlr review',
    'please review',
    'pls review',
    'again review',
    'please verify AIDP-1',
    'give me a note',
    'give a note',
    'give me an answer with a note',
    'give an answer and a note',
    'give me an answer with a note on AIDP-3',
    'can I approve',
    'can i approve AIDP-268?',
    'can I approve-ish',
    'review.',
  ].map((prompt) => ({ prompt, matches: true })),
  ...[
    'review why the run failed',
    'aidp-268 review why it stopped',
    'what does this file do',
    'please explain the review',
    'I want a review',
    'reviewer',
    'reviews',
    'verifying',
    'give me notes',
    'can I approver',
    '',
    'reviewé',
  ].map((prompt) => ({ prompt, matches: false })),
]

describe('the gate-review hook, through its settings command', () => {
  it.each(PROMPTS)('$prompt: matches $matches', ({ prompt, matches }) => {
    const result = runPromptHook(prompt)
    expect(result.status).toBe(0)
    if (matches) expect(result.stdout).toContain('"additionalContext"')
    else expect(result.stdout).toBe('')
  })
})
