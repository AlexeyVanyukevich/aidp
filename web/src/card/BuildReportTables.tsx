import { Badge } from '@zellige/react'
import type { BuildReportGroup, Stub, TestEntry } from './buildReports'

const PROOF = {
  before_code: { text: 'before code', tone: 'success' },
  against_base: { text: 'against base', tone: 'success' },
  guards_base: { text: 'guards base', tone: 'neutral' },
  refactor: { text: 'refactor', tone: 'neutral' },
  cannot_run: { text: 'cannot run', tone: 'warning' },
} as const

function stubText(stub: Stub): string {
  const label =
    stub.kept === 'stubbed' ? 'stubbed' : stub.kept === 'partial' ? 'kept in part' : 'kept whole'
  const what = `${stub.file}${stub.name === undefined ? '' : ` ${stub.name}`}`
  return `${label}: ${what}${stub.removed === undefined ? '' : `, removed: ${stub.removed}`}`
}

function Evidence({ entry }: { entry: TestEntry }) {
  return (
    <>
      {'way' in entry ? (
        <>
          <code>{entry.command}</code> <code>{entry.failing_line}</code>
          {entry.stubs.length > 0 && (
            <ul>
              {entry.stubs.map((stub, index) => (
                <li key={index}>{stubText(stub)}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        entry.why
      )}
      {entry.changed_assertions && <p>Assertions changed</p>}
    </>
  )
}

/** One Build attempt's saved proofs: its test entries, then its base runs, each a captioned table. */
export function BuildReportTables({ group }: { group: BuildReportGroup }) {
  return (
    <>
      {group.tests.length > 0 && (
        <table className="build-report">
          <caption>{`Build ${group.attempt}`}</caption>
          <thead>
            <tr>
              <th scope="col">Test</th>
              <th scope="col">Proof</th>
              <th scope="col">Evidence</th>
            </tr>
          </thead>
          <tbody>
            {group.tests.map((entry) => {
              const proof = PROOF['way' in entry ? entry.way : entry.reason]
              return (
                <tr key={entry.name}>
                  <th scope="row">{entry.name}</th>
                  <td>
                    <Badge tone={proof.tone}>{proof.text}</Badge>
                  </td>
                  <td>
                    <Evidence entry={entry} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {group.base_runs.length > 0 && (
        <table className="build-report">
          <caption>{`Build ${group.attempt} base runs`}</caption>
          <thead>
            <tr>
              <th scope="col">Criterion</th>
              <th scope="col">Counts</th>
              <th scope="col">Evidence</th>
            </tr>
          </thead>
          <tbody>
            {group.base_runs.map((run) => (
              <tr key={run.criterion}>
                <th scope="row">{run.criterion}</th>
                <td>{`${run.runs} runs, ${run.passed} passed, ${run.failed} failed`}</td>
                <td>
                  <code>{run.command}</code> on <code>{run.base_commit}</code>
                  <ul>
                    {run.quoted_lines.map((line, index) => (
                      <li key={index}>
                        <code>{line}</code>
                      </li>
                    ))}
                  </ul>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  )
}
