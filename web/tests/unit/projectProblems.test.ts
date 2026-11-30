import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/api'
import {
  commandProblem,
  inFlightProblem,
  NO_SHELL,
  repoPathProblem,
} from '../../src/projectProblems'

const refused = (details: Record<string, unknown>) =>
  new ApiError(400, 'validation_error', 'm', details)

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
