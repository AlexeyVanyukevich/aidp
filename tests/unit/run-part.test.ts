import { describe, expect, it } from 'vitest'
import { partCommand } from '../../scripts/run-part.js'

// The server and the web app start through their npm scripts. The runner starts as
// `node runner/bin/board-cli.mjs daemon`, never through npm, so the daemon's own environment is
// the owner's, with none of the PATH entries and variables `npm run` adds.
describe('partCommand', () => {
  it.each([
    { part: 'server', is: { via: 'npm', args: ['run', '--workspace', 'server', 'dev'] } },
    { part: 'web', is: { via: 'npm', args: ['run', '--workspace', 'web', 'dev'] } },
    { part: 'runner', is: { via: 'node', args: ['runner/bin/board-cli.mjs', 'daemon'] } },
    { part: 'nope', is: null },
    { part: '', is: null },
    { part: 'constructor', is: null },
  ])('$part', ({ part, is }) => {
    expect(partCommand(part)).toEqual(is)
  })
})
