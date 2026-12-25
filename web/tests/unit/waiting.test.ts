import { describe, expect, it } from 'vitest'
import { waitingLine } from '../../src/card/waiting'

interface Row {
  name: string
  waiting: { keys: string[]; one_frees: boolean } | null
  line: string | null
}
const rows: Row[] = [
  { name: 'null', waiting: null, line: null },
  {
    name: 'one key',
    waiting: { keys: ['AIDP-12'], one_frees: true },
    line: "Waiting for AIDP-12's run to finish.",
  },
  {
    name: 'two keys, either frees',
    waiting: { keys: ['AIDP-12', 'AIDP-14'], one_frees: true },
    line: 'Waiting for one of these runs to finish: AIDP-12, AIDP-14.',
  },
  {
    name: 'two keys, neither frees alone',
    waiting: { keys: ['AIDP-12', 'AIDP-14'], one_frees: false },
    line: 'Waiting for runs to finish: AIDP-12, AIDP-14.',
  },
]

describe('waitingLine', () => {
  it.each(rows)('$name (AC14)', ({ waiting, line }) => {
    expect(waitingLine(waiting)).toBe(line)
  })
})
