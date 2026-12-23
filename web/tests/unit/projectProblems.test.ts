import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/api'
import {
  commandProblem,
  inFlightProblem,
  keeperProblem,
  keptSwitchProblem,
  NO_SHELL,
  repoPathProblem,
} from '../../src/projectProblems'

const refused = (details: Record<string, unknown>) =>
  new ApiError(400, 'validation_error', 'm', details)

const KEEPER = {
  clone_failed:
    'The board could not clone that repository. Check the name, and that this machine can read it.',
  base_missing: 'origin has no branch of that name.',
  folder_in_use: 'The folder the board keeps for this key is already used by something else.',
  fetch_failed: 'The board could not fetch the base branch from origin. Try again.',
}

// AC15: each reason of the board's own git work, on the field the server names.
describe('keeperProblem', () => {
  it.each([
    ['clone_failed', 'github_repo'],
    ['base_missing', 'base_branch'],
    ['folder_in_use', 'key'],
    ['fetch_failed', 'command'],
    ['fetch_failed', 'setup_command'],
  ] as const)('%s on %s', (reason, field) => {
    expect(keeperProblem(refused({ field, reason, output: 'x' }))).toBe(KEEPER[reason])
  })

  it.each([
    ['another reason', refused({ field: 'key', reason: 'taken' })],
    ['no reason', refused({ field: 'key' })],
    ['a network failure', new Error('offline')],
  ])('says nothing of %s', (_name, error) => {
    expect(keeperProblem(error)).toBeUndefined()
  })
})

// A switch to the kept clone refused because a command does not resolve there.
describe('keptSwitchProblem', () => {
  it.each([
    [
      'setup_command',
      {},
      'The setup command does not resolve in the board’s clone of the base branch.',
    ],
    [
      'test_command',
      { name: 'unit' },
      'The test command unit does not resolve in the board’s clone of the base branch.',
    ],
    [
      'test_command',
      {},
      'A test command does not resolve in the board’s clone of the base branch.',
    ],
    ['no_shell', {}, NO_SHELL],
  ])('%s %j', (reason, more, sentence) => {
    expect(keptSwitchProblem(refused({ field: 'repo_path', reason, ...more }))).toBe(sentence)
  })

  it.each([
    ['another reason', refused({ field: 'repo_path', reason: 'taken' })],
    ['no reason', refused({ field: 'repo_path' })],
    ['a keeper reason', refused({ field: 'repo_path', reason: 'clone_failed' })],
    ['a network failure', new Error('offline')],
  ])('says nothing of %s', (_name, error) => {
    expect(keptSwitchProblem(error)).toBeUndefined()
  })
})

// AC13, AC15: each reason a repository path is refused for, in the page's own words.
describe('repoPathProblem', () => {
  it.each([
    ['not_absolute', {}, 'Give the absolute path of a folder on this machine.'],
    ['not_a_directory', {}, 'There is no folder at that path.'],
    ['not_git', {}, 'That folder is not a git repository.'],
    ['remote_mismatch', {}, 'No remote of that repository points at owner/pay.'],
    ['taken', { key: 'ZLC' }, 'ZLC already uses that repository.'],
    ['setup_command', {}, 'The setup command does not resolve in that repository.'],
    [
      'test_command',
      { name: 'unit' },
      'The test command unit does not resolve in that repository.',
    ],
    ['no_shell', {}, NO_SHELL],
    ['clone_failed', {}, KEEPER.clone_failed],
    ['base_missing', {}, KEEPER.base_missing],
    ['folder_in_use', {}, KEEPER.folder_in_use],
    ['fetch_failed', {}, KEEPER.fetch_failed],
    ['something_new', {}, 'That path cannot be used.'],
  ])('%s', (reason, more, sentence) => {
    const error = refused({ field: 'repo_path', reason, ...more })
    expect(repoPathProblem(error, 'owner/pay')).toBe(sentence)
  })

  it('has a sentence for a refusal on repo_path that gives no reason', () => {
    expect(repoPathProblem(refused({ field: 'repo_path' }), 'owner/pay')).toBe(
      'That path cannot be used.',
    )
  })
})

// AC10: every command field says no_shell in the same words, and its own words otherwise.
describe('commandProblem', () => {
  it.each([
    ['the registration form’s setup command', 'This command does not run in that repository.'],
    ['the setup-command form', 'This command does not run in that repository.'],
    [
      'a test-command form',
      'Enter a command of up to 500 characters that runs in that repository.',
    ],
  ])('%s says no_shell as R8 words it, and keeps its own sentence otherwise', (_form, own) => {
    expect(commandProblem(refused({ field: 'command', reason: 'no_shell' }), own)).toBe(NO_SHELL)
    expect(commandProblem(refused({ field: 'command' }), own)).toBe(own)
  })

  it.each(['clone_failed', 'base_missing', 'fetch_failed', 'folder_in_use'] as const)(
    'says %s in the board’s words on a command field',
    (reason) => {
      expect(commandProblem(refused({ field: 'command', reason }), 'own')).toBe(KEEPER[reason])
    },
  )

  it('words no_shell as R8 does', () => {
    expect(NO_SHELL).toBe('No shell was found to check the commands with; install Git for Windows.')
  })
})

describe('inFlightProblem', () => {
  it('names the task whose run is in flight', () => {
    const error = new ApiError(409, 'conflict', 'm', { reason: 'run_in_flight', task: 'PAY-3' })
    expect(inFlightProblem(error)).toBe(
      'PAY-3 has a run in flight; let it finish, or cancel it, then change the path.',
    )
  })

  it.each([
    ['another conflict', new ApiError(409, 'conflict', 'm', { reason: 'other' })],
    ['a refusal', refused({ field: 'repo_path', reason: 'taken' })],
    ['a network failure', new Error('offline')],
  ])('says nothing of %s', (_name, error) => {
    expect(inFlightProblem(error)).toBeUndefined()
  })
})
