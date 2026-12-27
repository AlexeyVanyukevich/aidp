import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MemberRemovalBody } from '../../src/auth/RemoveMemberDialog'

// The kit's published build cannot load in Node here.
vi.mock('@zellige/react', () => ({}))

describe('the member removal dialog’s body (AC47)', () => {
  it.each([
    { count: 0, sentence: 'No unfinished runs will fail.' },
    {
      count: 1,
      sentence: '1 unfinished run they started in AIDP will fail. Work not pushed is lost.',
    },
    {
      count: 3,
      sentence: '3 unfinished runs they started in AIDP will fail. Work not pushed is lost.',
    },
  ])('says exactly what $count runs mean', ({ count, sentence }) => {
    expect(renderToStaticMarkup(<MemberRemovalBody count={count} projectKey="AIDP" />)).toBe(
      `<p>${sentence}</p>`,
    )
  })
})
