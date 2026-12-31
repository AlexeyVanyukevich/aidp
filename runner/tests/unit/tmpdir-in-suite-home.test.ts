import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { describe, expect, inject, it } from 'vitest'

interface Row {
  name: string
  actual: () => string | undefined
}

// Plain strings, no realpath: the global setup made the home from the same tmpdir() string.
const rows: Row[] = [
  { name: 'tmpdir() in the process', actual: () => tmpdir() },
  {
    name: 'tmpdir() in a spawned child',
    actual: () =>
      execFileSync(process.execPath, ['-p', "require('node:os').tmpdir()"], {
        encoding: 'utf8',
      }).trim(),
  },
  { name: 'TMPDIR', actual: () => process.env.TMPDIR },
  { name: 'TEMP', actual: () => process.env.TEMP },
  { name: 'TMP', actual: () => process.env.TMP },
]

describe('the temporary directory is the suite home', () => {
  it.each(rows)('$name', ({ actual }) => {
    expect(actual()).toBe(inject('suiteHome'))
  })
})
