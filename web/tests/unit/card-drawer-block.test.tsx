import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { BlockReason } from '../../src/card/CardDrawer'
import type { Block } from '../../src/types'

// The unit project cannot load the kit's ESM; BlockReason renders none of it.
vi.mock('@zellige/react', () => ({}))

const signIn: Block = {
  cause: 'step_failed',
  stage: 'build',
  command: 'Claude sign-in',
  output: 'Claude sign-in is not chosen for PAY. Choose how, then Resume.',
}
const refused: Block = {
  cause: 'refused',
  stage: 'build',
  refusal: 'sign_in',
  account: 'Work',
  message: 'Invalid bearer token',
  api_status: null,
  window: null,
  resets_at: null,
}
const other: Block = {
  cause: 'step_failed',
  stage: 'tests',
  command: 'make test',
  output: 'denied',
}

describe('the drawer’s reason for a blocked card (AC16)', () => {
  it('shows a Claude sign-in sentence once, with no command output', () => {
    const html = renderToStaticMarkup(<BlockReason block={signIn} />)
    expect(html.split('is not chosen for PAY').length - 1).toBe(1)
    expect(html).not.toContain('Command output')
  })

  it('shows a refused account’s message apart, in a preformatted block', () => {
    const html = renderToStaticMarkup(<BlockReason block={refused} />)
    expect(html).toContain('The Claude account &quot;Work&quot; was refused')
    expect(html).toMatch(/<pre[^>]*>Claude Code said: Invalid bearer token<\/pre>/)
    expect(html).not.toMatch(/<p>[^<]*Claude Code said/)
  })

  it('keeps the command output of another step failure', () => {
    const html = renderToStaticMarkup(<BlockReason block={other} />)
    expect(html).toContain('Command output')
    expect(html).toContain('denied')
  })
})

const cannotRun: Block = {
  cause: 'cannot_run',
  stage: 'tests',
  missing: 'prerequisite',
  command: 'make test',
  message: 'Docker is not installed.',
  output: 'denied',
}
const SLEPT = 'The machine slept for 15 min 54 s while the command ran.'
const BLOCKS = [
  { name: 'a failed step', block: other },
  { name: 'a command that cannot run', block: cannotRun },
  { name: 'a refusal', block: refused },
]

describe('the drawer’s note of a sleep', () => {
  it.each(BLOCKS)('AC14: stands right under the reason of $name', ({ block }) => {
    const html = renderToStaticMarkup(<BlockReason block={{ ...block, slept_ms: 954_000 }} />)
    expect(html).toMatch(
      new RegExp(`^<p>[^<]*</p><p class="block-slept">${SLEPT}</p><(pre|details)`),
    )
  })

  it.each(BLOCKS.flatMap((row) => [0, undefined].map((slept_ms) => ({ ...row, slept_ms }))))(
    'AC14: is not written for $name with slept time $slept_ms',
    ({ block, slept_ms }) => {
      const shown = slept_ms === undefined ? block : { ...block, slept_ms }
      expect(renderToStaticMarkup(<BlockReason block={shown} />)).not.toContain('machine slept')
    },
  )

  it('AC14: a timed-out step with no output has its reason and no command output', () => {
    const block: Block = {
      ...other,
      output: '',
      exit_code: null,
      timed_out: true,
      timeout_seconds: 1800,
    }
    expect(renderToStaticMarkup(<BlockReason block={block} />)).toBe(
      '<p>This step timed out at its 30 min limit: make test</p>',
    )
  })
})
