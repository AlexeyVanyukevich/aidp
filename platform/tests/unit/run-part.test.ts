import { describe, expect, it } from 'vitest'
import { partArgs } from '../../src/run-part.js'

describe('partArgs', () => {
  it.each([
    { part: 'server', is: ['run', '--workspace', 'server', 'dev'] },
    { part: 'web', is: ['run', '--workspace', 'web', 'dev'] },
    { part: 'runner', is: ['run', '--workspace', 'runner', 'daemon'] },
    { part: 'nope', is: null },
    { part: '', is: null },
    { part: 'constructor', is: null },
  ])('$part', ({ part, is }) => {
    expect(partArgs(part)).toEqual(is)
  })
})
