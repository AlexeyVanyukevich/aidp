import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ChangePasswordForm, SignInForm } from '../../src/auth/Forms'
import { MembersList } from '../../src/auth/MembersList'
import {
  INVALID_LINK,
  InviteForm,
  inviteError,
  inviteToken,
  TRY_LATER,
} from '../../src/auth/InviteAccept'
import { ApiError } from '../../src/api'

// The kit's published build cannot load in Node here.
vi.mock('@zellige/react', () => ({
  Button: ({ children, type }: { children?: unknown; type?: string }) => (
    <button type={(type ?? 'button') as 'button'}>{children as string}</button>
  ),
  Field: ({ label, error, children }: { label: string; error?: string; children?: unknown }) => (
    <div>
      <label>
        {label}
        {children as string}
      </label>
      {error === undefined ? null : <span data-field-error>{error}</span>}
    </div>
  ),
  Input: ({ name, type }: { name?: string; type?: string }) => <input name={name} type={type} />,
  Notice: ({ children, tone }: { children?: unknown; tone?: string }) => (
    <output data-tone={tone}>{children as string}</output>
  ),
}))

const noop = () => {}
const MEMBERS = [
  { user_id: 'u1', email: 'owner@example.com', role: 'owner' as const },
  { user_id: 'u2', email: 'member@example.com', role: 'member' as const },
]

describe('SignInForm (AC21)', () => {
  const html = renderToStaticMarkup(<SignInForm onSubmit={noop} error={undefined} busy={false} />)
  it('labels its fields and names its button', () => {
    expect(html).toContain('Email')
    expect(html).toContain('Password')
    expect(html).toContain('type="password"')
    expect(html).toContain('>Sign in</button>')
  })
  it('puts an error in an announced region', () => {
    const failed = renderToStaticMarkup(
      <SignInForm onSubmit={noop} error="That email and password do not match." busy={false} />,
    )
    expect(failed).toContain('<output data-tone="danger">That email and password do not match.')
  })
})

describe('ChangePasswordForm (AC21)', () => {
  it('labels both fields, names the button and states the rule', () => {
    const html = renderToStaticMarkup(
      <ChangePasswordForm onSubmit={noop} error="Use at least 12 characters." busy={false} />,
    )
    expect(html).toContain('Current password')
    expect(html).toContain('New password')
    expect(html).toContain('>Change password</button>')
    expect(html).toContain('<output data-tone="danger">Use at least 12 characters.')
  })
})

describe('MembersList (AC21)', () => {
  it('shows the add and remove controls to an owner only', () => {
    const owner = renderToStaticMarkup(
      <MembersList members={MEMBERS} isOwner onAdd={noop} onRemove={noop} error={undefined} />,
    )
    expect(owner).toContain('Email of the person to add')
    expect(owner).toContain('>Add member</button>')
    expect(owner).toContain('>Remove member@example.com</button>')
    expect(owner).not.toContain('Remove owner@example.com')

    const member = renderToStaticMarkup(
      <MembersList
        members={MEMBERS}
        isOwner={false}
        onAdd={noop}
        onRemove={noop}
        error={undefined}
      />,
    )
    expect(member).toContain('member@example.com')
    expect(member).not.toContain('Add member')
    expect(member).not.toContain('Remove')
  })

  it('announces an error', () => {
    const html = renderToStaticMarkup(
      <MembersList
        members={MEMBERS}
        isOwner
        onAdd={noop}
        onRemove={noop}
        error="No such account."
      />,
    )
    expect(html).toContain('<output data-tone="danger">No such account.')
  })
})

describe('the invitation page (AC11)', () => {
  it('asks for one password, states the rule and names the button', () => {
    const html = renderToStaticMarkup(<InviteForm onSubmit={noop} error={undefined} busy={false} />)
    expect(html).toContain('Password')
    expect(html).toContain('type="password"')
    expect(html).toContain('>Join</button>')
    expect(html).not.toContain('Email')
  })

  it('puts a refusal in an announced region', () => {
    const html = renderToStaticMarkup(
      <InviteForm onSubmit={noop} error={INVALID_LINK} busy={false} />,
    )
    expect(html).toContain(`<output data-tone="danger">${INVALID_LINK}`)
  })

  it.each([
    { name: 'a hash with a token', hash: '#abc_-1', token: 'abc_-1' },
    { name: 'an empty fragment', hash: '#', token: undefined },
    { name: 'no fragment', hash: '', token: undefined },
  ])('reads the token from $name', ({ hash, token }) => {
    expect(inviteToken(hash)).toBe(token)
  })

  it.each([
    { name: 'a refused token', error: new ApiError(401, 'unauthorized', 'x'), text: INVALID_LINK },
    { name: 'a limited address', error: new ApiError(429, 'rate_limited', 'x'), text: TRY_LATER },
    {
      name: 'a short password',
      error: new ApiError(400, 'validation_error', 'x'),
      text: 'Use at least 12 characters.',
    },
    { name: 'an unknown failure', error: new Error('boom'), text: INVALID_LINK },
  ])('words $name', ({ error, text }) => {
    expect(inviteError(error)).toBe(text)
  })
})
