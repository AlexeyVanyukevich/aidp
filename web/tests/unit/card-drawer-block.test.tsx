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
const refused = {
  cause: 'refused',
  stage: 'build',
  refusal: 'sign_in',
  account: 'Work',
  message: 'Invalid bearer token',
  api_status: null,
  window: null,
  resets_at: null,
} as Block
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
