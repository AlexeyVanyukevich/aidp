import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  BATCH_SUGGEST_OPTIONS,
  BatchSuggestions,
  batchSuggestSaved,
  BATCH_SUGGEST_FAILED,
  timeoutProblem,
} from '../../src/routes/Settings'
import { InvitationForm, inviteLink } from '../../src/auth/InvitationForm'
import { MembersList } from '../../src/auth/MembersList'
import { ApiError } from '../../src/api'
import { boardSettingsProblem, HostedValues } from '../../src/routes/BoardSettings'

// The kit's published build cannot load in Node here.
vi.mock('@zellige/react', () => ({
  Button: ({ children, type }: { children?: unknown; type?: string }) => (
    <button type={(type ?? 'button') as 'button'}>{children as string}</button>
  ),
  Field: ({ label, hint, children }: { label?: string; hint?: string; children?: unknown }) => (
    <div>
      {label}
      {hint}
      {children as string}
    </div>
  ),
  Input: ({ name, value, readOnly }: { name?: string; value?: string; readOnly?: boolean }) => (
    <input name={name} value={value} readOnly={readOnly} />
  ),
  Notice: ({ children, tone }: { children?: unknown; tone?: string }) => (
    <output data-tone={tone}>{children as string}</output>
  ),
  RadioGroup: ({
    label,
    value,
    children,
  }: {
    label: string
    value: string | null
    children?: unknown
  }) => (
    <div role="radiogroup" aria-label={label} data-value={value}>
      {children as string}
    </div>
  ),
  Radio: ({ value, children }: { value: string; children?: unknown }) => (
    <label data-radio={value}>{children as string}</label>
  ),
  Loading: () => null,
  Trouble: () => null,
}))

describe('batchSuggestSaved and the options', () => {
  it.each([
    ['whole', 'Batch suggestions saved: The whole batch in one help.'],
    ['one', 'Batch suggestions saved: One question at a time.'],
  ] as const)('says %s was saved with the radio’s label', (value, text) => {
    expect(batchSuggestSaved(value)).toBe(text)
  })

  it('offers the two radios by their labels', () => {
    expect(BATCH_SUGGEST_OPTIONS).toEqual([
      { value: 'whole', label: 'The whole batch in one help' },
      { value: 'one', label: 'One question at a time' },
    ])
  })

  it('words the failure', () => {
    expect(BATCH_SUGGEST_FAILED).toBe('The setting could not be saved. Try again.')
  })
})

describe('the Batch suggestions section', () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <BatchSuggestions projectKey="PAY" saved="one" announce={() => {}} />
    </QueryClientProvider>,
  )

  it('is an h2 holding the named radio group, then the button', () => {
    const heading = html.indexOf('<h2>Batch suggestions</h2>')
    const group = html.indexOf('aria-label="How a batch of questions is suggested"')
    const button = html.indexOf('Save batch suggestions')
    expect(heading).toBeGreaterThanOrEqual(0)
    expect(group).toBeGreaterThan(heading)
    expect(button).toBeGreaterThan(group)
  })

  it('checks the saved value', () => {
    expect(html).toContain('data-value="one"')
    expect(html).toContain('The whole batch in one help')
    expect(html).toContain('One question at a time')
  })
})

describe('the invitation form (AC11, AC12)', () => {
  const noop = () => {}
  const props = {
    onCreate: noop,
    onCopy: noop,
    onRevoke: noop,
    link: undefined,
    pending: [],
    busy: false,
    status: '',
    error: undefined,
  }
  const render = (over: Partial<Parameters<typeof InvitationForm>[0]> = {}) =>
    renderToStaticMarkup(<InvitationForm {...props} {...over} />)

  it('builds the link with the token in the fragment only', () => {
    expect(inviteLink('https://board.example', 'abc')).toBe('https://board.example/invite#abc')
  })

  it('offers an email field and the Create invitation link button, and no link yet', () => {
    const html = render()
    expect(html).toContain('Email of the person to invite')
    expect(html).toContain('>Create invitation link</button>')
    expect(html).not.toContain('>Copy</button>')
    expect(html).not.toContain('Pending invitations')
  })

  it('shows the link once in a read-only field with a Copy button and announces it', () => {
    const html = render({
      link: 'https://board.example/invite#abc',
      status: 'Invitation link for a@x.io created.',
    })
    expect(html).toContain('value="https://board.example/invite#abc"')
    expect(html).toContain('readOnly')
    expect(html).toContain('>Copy</button>')
    expect(html).toContain('<output>Invitation link for a@x.io created.')
  })

  it('lists pending invitations with a Revoke button each', () => {
    const html = render({
      pending: [{ id: '1', email: 'a@x.io', expires_at: '2026-03-08T12:00:00.000Z' }],
    })
    expect(html).toContain('Pending invitations')
    expect(html).toContain('a@x.io')
    expect(html).toContain('>Revoke a@x.io</button>')
  })

  it('announces an error', () => {
    expect(render({ error: 'Enter a valid email address.' })).toContain(
      '<output data-tone="danger">Enter a valid email address.',
    )
  })
})

describe('the members hint (AC11)', () => {
  it('points to the invitation form instead of requiring an account', () => {
    const html = renderToStaticMarkup(
      <MembersList members={[]} isOwner onAdd={() => {}} onRemove={() => {}} error={undefined}>
        <p>invitation form</p>
      </MembersList>,
    )
    expect(html).not.toContain('They need an account')
    expect(html).toContain('no account, create an invitation link')
    expect(html).toContain('invitation form')
  })
})

const refused = (field: string) =>
  new ApiError(400, 'validation_error', 'bad', { field }) as unknown as Error

describe('the settings problems', () => {
  const cases: { name: string; got: string; want: string }[] = [
    {
      name: 'a refused ceiling',
      got: boardSettingsProblem(refused('context_ceiling_tokens'), '0'),
      want: 'Context ceiling: 0 is not a number of tokens. Enter a whole number above 0.',
    },
    {
      name: 'a refused project',
      got: boardSettingsProblem(refused('board_project_key'), '1'),
      want: "The board's own project: choose None or a project of this board.",
    },
    {
      name: 'a refused timeout',
      got: timeoutProblem(refused('test_timeout_seconds'), '0'),
      want: '0 is not a number of seconds. Enter a whole number from 1 to 86400.',
    },
  ]
  it.each(cases)('words $name', ({ got, want }) => {
    expect(got).toBe(want)
  })
})

describe('the hosted board’s values', () => {
  const base = {
    resume_at_reset: false,
    context_ceiling_tokens: 150000,
    claude_allow_untested: false,
  }
  const cases = [
    { name: 'a member', key: 'AIDP', set: true, shown: '<dd>AIDP</dd>' },
    { name: 'a non-member', key: null, set: true, shown: '<dd>Set</dd>' },
    { name: 'no project chosen', key: null, set: false, shown: '<dd>None</dd>' },
  ]
  it.each(cases)('reads as $shown to $name', ({ key, set, shown }) => {
    const html = renderToStaticMarkup(
      <HostedValues settings={{ ...base, board_project_key: key, board_project_set: set }} />,
    )
    expect(html).toContain(shown)
    expect(html).toContain('./run settings:set')
    expect(html).not.toContain('<input')
    if (key === null) expect(html).not.toContain('AIDP')
  })
})
