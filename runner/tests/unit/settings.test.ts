import { describe, expect, it } from 'vitest'
import {
  commandTimeoutMs,
  DEFAULT_SETTINGS,
  SettingsReader,
  type BoardSettingsAnswer,
} from '../../src/settings.js'

const answer = (over: Partial<BoardSettingsAnswer> = {}): BoardSettingsAnswer => ({
  context_ceiling_tokens: 150_000,
  board_project_key: 'AIDP',
  allow_untested: false,
  ...over,
})

describe('SettingsReader (AC8)', () => {
  it('gives each piece of work the values the board gave just before it', async () => {
    const answers = [
      answer({ context_ceiling_tokens: 90_000, allow_untested: true }),
      answer({ context_ceiling_tokens: 120_000, board_project_key: 'PAY' }),
    ]
    const reader = new SettingsReader({ settings: async () => answers.shift()! }, () => undefined)
    expect(await reader.read()).toEqual({
      contextCeilingTokens: 90_000,
      boardProjectKey: 'AIDP',
      allowUntested: true,
    })
    expect(await reader.read()).toEqual({
      contextCeilingTokens: 120_000,
      boardProjectKey: 'PAY',
      allowUntested: false,
    })
  })

  it.each([
    { name: 'before any read', first: false, expected: DEFAULT_SETTINGS },
    {
      name: 'after a read',
      first: true,
      expected: { contextCeilingTokens: 90_000, boardProjectKey: 'PAY', allowUntested: true },
    },
  ])(
    'uses the last values and logs one line when a read fails $name',
    async ({ first, expected }) => {
      let reads = 0
      const lines: string[] = []
      const reader = new SettingsReader(
        {
          settings: async () => {
            reads += 1
            if (first && reads === 1)
              return answer({
                context_ceiling_tokens: 90_000,
                board_project_key: 'PAY',
                allow_untested: true,
              })
            throw new TypeError('fetch failed')
          },
        },
        (line) => lines.push(line),
      )
      if (first) await reader.read()
      expect(await reader.read()).toEqual(expected)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('could not be read')
    },
  )

  it('treats every project as managed when the board names none to this runner', async () => {
    const reader = new SettingsReader(
      { settings: async () => answer({ board_project_key: null }) },
      () => undefined,
    )
    expect((await reader.read()).boardProjectKey).toBe('')
  })
})

describe('commandTimeoutMs (AC9)', () => {
  it.each([
    {
      name: 'a project that carries seconds',
      project: { test_timeout_seconds: 7200 },
      ms: 7_200_000,
    },
    { name: 'a project block from an older board', project: {}, ms: 1_800_000 },
  ])('is $ms for $name', ({ project, ms }) => {
    expect(commandTimeoutMs(project)).toBe(ms)
  })
})

describe('claude_accounts (AC10)', () => {
  it('is undefined before any answer, and the last answer after a failed read', async () => {
    const answers: (BoardSettingsAnswer | Error)[] = [
      new Error('down'),
      answer({ claude_accounts: true }),
      new Error('down'),
    ]
    const reader = new SettingsReader(
      {
        settings: async () => {
          const next = answers.shift()!
          if (next instanceof Error) throw next
          return next
        },
      },
      () => undefined,
    )
    await reader.read()
    expect(reader.claudeAccounts).toBeUndefined()
    await reader.read()
    expect(reader.claudeAccounts).toBe(true)
    await reader.read()
    expect(reader.claudeAccounts).toBe(true)
  })
})
