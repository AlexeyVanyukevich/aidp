import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../src/api'
import { NO_SHELL } from '../../src/projectProblems'

// AC10: each command field the page can show without a press renders R8's no_shell sentence
// when the server could not check its command, and its own sentence otherwise. The forms that
// open only on a press (the setup-command form, a test command's edit form) cannot be reached by
// a static render (AIDP-249); they call the same `commandProblem`.

/** What every mutation on the page reports: failed with this error. */
const state = vi.hoisted(() => ({ error: undefined as unknown }))

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isError: false, refetch: () => undefined }),
  useMutation: () => ({
    error: state.error,
    isError: true,
    isPending: false,
    isSuccess: false,
    data: undefined,
    mutate: () => undefined,
    reset: () => undefined,
  }),
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
}))

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: unknown; to: string }) => (
    <a href={to}>{children as string}</a>
  ),
  useParams: () => ({ key: 'PAY' }),
}))

// The kit's published build cannot load in Node here. A field shows its error, marked with the
// field's label, so a test can tell which field a sentence is on.
vi.mock('@zellige/react', () => ({
  Button: ({ children }: { children?: unknown }) => <button>{children as string}</button>,
  Empty: ({ children }: { children?: unknown }) => <div>{children as string}</div>,
  Field: ({ label, error, children }: { label: string; error?: string; children?: unknown }) => (
    <div>
      {children as string}
      {error === undefined ? null : <p data-error-for={label}>{error}</p>}
    </div>
  ),
  Input: () => <input />,
  Notice: ({ children }: { children?: unknown }) => <output>{children as string}</output>,
  Select: ({ label }: { label?: string }) => <select aria-label={label ?? 'select'} />,
  RadioGroup: () => <div />,
  Radio: () => <span />,
  Loading: () => null,
  Trouble: () => null,
}))

const { Projects } = await import('../../src/routes/Projects')
const { Settings } = await import('../../src/routes/Settings')

const KEEPER: Record<string, string> = {
  clone_failed:
    'The board could not clone that repository. Check the name, and that this machine can read it.',
  base_missing: 'origin has no branch of that name.',
  folder_in_use: 'The folder the board keeps for this key is already used by something else.',
}

const refusal = (field: string, reason?: string) =>
  new ApiError(400, 'validation_error', 'm', {
    field,
    ...(reason === undefined ? {} : { reason }),
  })

/** The sentence on the field labelled `label`, or undefined when it shows none. */
function sentenceOn(markup: string, label: string): string | undefined {
  const match = new RegExp(`<p data-error-for="${label}">([^<]*)</p>`).exec(markup)
  return match?.[1]?.replaceAll('&#x27;', '’')
}

beforeEach(() => {
  state.error = undefined
})

describe('the command fields a page shows without a press', () => {
  it.each([
    {
      name: 'the registration form’s setup command',
      page: Projects,
      field: 'setup_command',
      label: 'Setup command',
      own: 'This command does not run in that repository.',
    },
    {
      name: 'the settings page’s add-command form',
      page: Settings,
      field: 'command',
      label: 'Command',
      own: 'Enter a command of up to 500 characters that runs in that repository.',
    },
  ])('AC10: $name shows no_shell in R8’s words, and its own sentence otherwise', (row) => {
    state.error = refusal(row.field, 'no_shell')
    expect(sentenceOn(renderToStaticMarkup(<row.page />), row.label)).toBe(NO_SHELL)
    state.error = refusal(row.field)
    expect(sentenceOn(renderToStaticMarkup(<row.page />), row.label)).toBe(row.own)
  })

  it.each([
    ['clone_failed', 'github_repo', 'GitHub repository'],
    ['base_missing', 'base_branch', 'Base branch'],
    ['folder_in_use', 'key', 'Key'],
  ])('AC15: the registration form words %s on the %s field', (reason, field, label) => {
    state.error = refusal(field, reason)
    expect(sentenceOn(renderToStaticMarkup(<Projects />), label)).toBe(KEEPER[reason])
  })

  it('AC13: the board-kept choice is the default and hides the Repository path field', () => {
    state.error = refusal('repo_path', 'not_git')
    expect(sentenceOn(renderToStaticMarkup(<Projects />), 'Repository path')).toBeUndefined()
  })
})
