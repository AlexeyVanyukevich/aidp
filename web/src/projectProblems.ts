import { invalidReason } from './errors'

/** What any command field says when the server had no shell to check the command with. */
export const NO_SHELL = 'No shell was found to check the commands with; install Git for Windows.'

const CANNOT_USE = 'That path cannot be used.'

const KEEPER_SENTENCES: Record<string, string> = {
  clone_failed:
    'The board could not clone that repository. Check the name, and that this machine can read it.',
  base_missing: 'origin has no branch of that name.',
  folder_in_use: 'The folder the board keeps for this key is already used by something else.',
  fetch_failed: 'The board could not fetch the base branch from origin. Try again.',
}

/**
 * The sentence for a failure of the board's own git work (a clone it could not make, a base branch
 * origin lacks, a folder it cannot use, a fetch that failed); undefined for any other refusal.
 */
export function keeperProblem(error: unknown): string | undefined {
  const reason = invalidReason(error)?.reason
  return reason === undefined ? undefined : KEEPER_SENTENCES[reason]
}

/**
 * The sentence for a switch to the kept clone refused because a command does not resolve in the
 * board's clone (or no shell could check it); undefined for any other refusal.
 */
export function keptSwitchProblem(error: unknown): string | undefined {
  const refusal = invalidReason(error)
  switch (refusal?.reason) {
    case 'setup_command':
      return 'The setup command does not resolve in the board’s clone of the base branch.'
    case 'test_command':
      return refusal.name === undefined
        ? 'A test command does not resolve in the board’s clone of the base branch.'
        : `The test command ${refusal.name} does not resolve in the board’s clone of the base branch.`
    case 'no_shell':
      return NO_SHELL
    case undefined:
    default:
      return undefined
  }
}

/**
 * A refused repository path, in the page's words: one sentence per reason the server gives, and a
 * plain one for a reason this page does not know yet. `githubRepo` is the project's own.
 */
export function repoPathProblem(error: unknown, githubRepo: string): string {
  const refusal = invalidReason(error)
  switch (refusal?.reason) {
    case 'not_absolute':
      return 'Give the absolute path of a folder on this machine.'
    case 'not_a_directory':
      return 'There is no folder at that path.'
    case 'not_git':
      return 'That folder is not a git repository.'
    case 'remote_mismatch':
      return `No remote of that repository points at ${githubRepo}.`
    case 'taken':
      return refusal.key === undefined
        ? 'Another project already uses that repository.'
        : `${refusal.key} already uses that repository.`
    case 'setup_command':
      return 'The setup command does not resolve in that repository.'
    case 'test_command':
      return refusal.name === undefined
        ? 'A test command does not resolve in that repository.'
        : `The test command ${refusal.name} does not resolve in that repository.`
    case 'no_shell':
      return NO_SHELL
    case 'clone_failed':
    case 'base_missing':
    case 'folder_in_use':
    case 'fetch_failed':
      return KEEPER_SENTENCES[refusal.reason]!
    // No reason, or one this page does not know yet.
    case undefined:
    default:
      return CANNOT_USE
  }
}

/** A refused command, on any command field: no_shell in R8's words, else the field's own. */
export function commandProblem(error: unknown, own: string): string {
  if (invalidReason(error)?.reason === 'no_shell') return NO_SHELL
  return keeperProblem(error) ?? own
}

/** The form's alert for a change refused because a run of the project is in flight. */
export function inFlightProblem(error: unknown): string | undefined {
  const refusal = invalidReason(error)
  if (refusal?.reason !== 'run_in_flight') return undefined
  return `${refusal.task ?? 'A task'} has a run in flight; let it finish, or cancel it, then change the path.`
}
