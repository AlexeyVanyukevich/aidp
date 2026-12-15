import { describe, expect, it } from 'vitest'
import {
  citationFindings,
  findCitations,
  lineCountOf,
  type Citation,
} from '../../src/modules/specs/spec-citations.js'

const place = (path: string, start: number, end: number = start): Citation => ({
  path,
  start,
  end,
  text: end === start ? `${path}:${start}` : `${path}:${start}-${end}`,
})

describe('findCitations', () => {
  it.each<[string, string, Citation[]]>([
    ['in Context', '## Context\n- It reads `src/a.ts:12`.\n', [place('src/a.ts', 12)]],
    ['in Requirements', '## Requirements\n1. R1 – see `src/b.ts:3`.\n', [place('src/b.ts', 3)]],
    [
      'twice, reported once',
      '## Context\n`src/a.ts:12` and again `src/a.ts:12`\n',
      [place('src/a.ts', 12)],
    ],
    ['a range', '## Context\n`a/b.ts:3-9`\n', [place('a/b.ts', 3, 9)]],
    ['a bare file with an extension', '## Context\n`README.md:4`\n', [place('README.md', 4)]],
    ['in Goal', '## Goal\n`src/a.ts:1`\n', []],
    ['in Out of scope', '## Out of scope\n- `src/a.ts:1`\n', []],
    ['in Acceptance criteria', '## Acceptance criteria\n- AC1 (R1): `src/a.ts:1`\n', []],
    ['outside backticks', '## Context\nsee src/a.ts:12\n', []],
    ['a linked key', '## Context\n`ZLR:src/x.ts:3`\n', []],
    ['a time', '## Context\nat `12:30`\n', []],
    ['a path with no slash or extension', '## Context\n`Makefile:3`\n', []],
    ['headings in other case', '## CONTEXT\n`src/a.ts:2`\n', [place('src/a.ts', 2)]],
    [
      'order of first appearance',
      '## Requirements\n`z/y.ts:1`\n## Context\n`a/b.ts:2`\n',
      [place('z/y.ts', 1), place('a/b.ts', 2)],
    ],
  ])('%s', (_name, markdown, expected) => {
    expect(findCitations(markdown)).toEqual(expected)
  })
})

describe('citationFindings', () => {
  const counts = new Map([
    ['src/a.ts', 3],
    ['src/empty.ts', 0],
  ])
  const lookup = (path: string) => counts.get(path) ?? null

  it.each<[string, Citation, boolean]>([
    ['a line inside', place('src/a.ts', 2), false],
    ['line 1', place('src/a.ts', 1), false],
    ['the last line', place('src/a.ts', 3), false],
    ['a range to the last line', place('src/a.ts', 1, 3), false],
    ['a file not there', place('src/gone.ts', 1), true],
    ['line 0', place('src/a.ts', 0), true],
    ['one past the last', place('src/a.ts', 4), true],
    ['an end past the last', place('src/a.ts', 2, 4), true],
    ['an end before its start', place('src/a.ts', 3, 2), true],
    ['a line in an empty file', place('src/empty.ts', 1), true],
  ])('%s', (_name, citation, bad) => {
    expect(citationFindings([citation], lookup).length).toBe(bad ? 1 : 0)
  })

  it('says what is wrong', () => {
    const [missing, range] = citationFindings(
      [place('src/gone.ts', 1), place('src/a.ts', 9)],
      lookup,
    )
    expect(missing).toEqual({ citation: place('src/gone.ts', 1), problem: 'no such file' })
    expect(range).toEqual({
      citation: place('src/a.ts', 9),
      problem: 'line out of range; the file has 3 lines',
    })
  })
})

describe('lineCountOf', () => {
  it.each<[string, string, number]>([
    ['a final newline', 'a\nb\nc\n', 3],
    ['no final newline', 'a\nb\nc', 3],
    ['empty', '', 0],
    ['CRLF', 'a\r\nb\r\n', 2],
  ])('%s', (_name, text, expected) => {
    expect(lineCountOf(text)).toBe(expected)
  })
})
