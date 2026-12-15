import { describe, expect, it } from 'vitest'
import { waitingLine } from '../../src/card/waiting'

interface Row {
  name: string
  waiting: { key: string } | null
  line: string | null
}
const rows: Row[] = [
  { name: 'null', waiting: null, line: null },
  { name: 'AIDP key', waiting: { key: 'AIDP-12' }, line: "Waiting for AIDP-12's run to finish." },
  { name: 'ZLR key', waiting: { key: 'ZLR-3' }, line: "Waiting for ZLR-3's run to finish." },
]

describe('waitingLine', () => {
  it.each(rows)('$name', ({ waiting, line }) => {
    expect(waitingLine(waiting)).toBe(line)
  })
})
