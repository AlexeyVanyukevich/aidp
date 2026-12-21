import type { StartOutcome, StartResult } from '../types'

const NOT_WRITTEN: Record<Exclude<StartOutcome, 'written'>, string> = {
  settings_changed: 'the settings changed since this task began',
  not_merged: 'the pull request is not merged',
  unreadable: 'the pull request could not be read',
  no_pr: 'there is no pull request',
}

/** What became of writing a Start task's commands, with the commands its spec named. */
export function StartCommands({ projectKey, result }: { projectKey: string; result: StartResult }) {
  return (
    <>
      <p>
        {result.outcome === 'written'
          ? `The board wrote these commands to ${projectKey}’s settings.`
          : `The board did not write these commands to ${projectKey}’s settings: ${NOT_WRITTEN[result.outcome]}. Enter them in the settings yourself.`}
      </p>
      <ul>
        <li>Setup: {result.setup === null ? 'none' : <code>{result.setup}</code>}</li>
        {result.tests.map((test) => (
          <li key={test.name}>
            Test {test.name}
            {test.default ? ' (default)' : ''}: <code>{test.command}</code>
          </li>
        ))}
      </ul>
    </>
  )
}
