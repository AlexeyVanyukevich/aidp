import { describe, expect, it } from 'vitest'
import { unsavedProofs, type ProofRow } from '../../src/unsaved-proofs.js'

const none = (test: string, criterion = 'AC1'): ProofRow => ({ criterion, test, proof: 'none' })
const saved = (name: string) => ({ name })

interface Row {
  name: string
  proofs: ProofRow[] | undefined
  entries: { name: string }[]
  expected: string[]
}

const ROWS: Row[] = [
  { name: 'a none test with no entry', proofs: [none('T1')], entries: [], expected: ['T1'] },
  {
    name: 'a none test saved as a failing run',
    proofs: [none('T1')],
    entries: [saved('T1')],
    expected: [],
  },
  {
    name: 'a none test saved with a reason (guards_base or cannot_run)',
    proofs: [none('T1'), none('T2')],
    entries: [saved('T1'), saved('T2')],
    expected: [],
  },
  {
    name: 'a name under two criteria is returned once, in report order',
    proofs: [none('T2', 'AC1'), none('T1', 'AC2'), none('T2', 'AC3')],
    entries: [],
    expected: ['T2', 'T1'],
  },
  {
    name: 'a proof name with markup escapes matches an entry with the characters',
    proofs: [none('says &quot;a&quot; &amp; b &lt;c&gt;')],
    entries: [saved('says "a" & b <c>')],
    expected: [],
  },
  {
    name: 'a name with surrounding spaces',
    proofs: [none('  T1 ')],
    entries: [saved('T1 ')],
    expected: [],
  },
  {
    name: 'an entry proof is never returned',
    proofs: [{ criterion: 'AC1', test: 'T1', proof: 'entry' }],
    entries: [],
    expected: [],
  },
  { name: 'a report with no proofs', proofs: undefined, entries: [], expected: [] },
  { name: 'a report with empty proofs', proofs: [], entries: [], expected: [] },
]

describe('unsavedProofs', () => {
  it.each(ROWS)('$name', ({ proofs, entries, expected }) => {
    expect(unsavedProofs(proofs, entries)).toEqual(expected)
  })
})
