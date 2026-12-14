import { describe, expect, it } from 'vitest'
import {
  decide,
  needsRead,
  readGit,
  statusPaths,
  rolloverNote,
  startCeiling,
  type GitRead,
} from '../../src/context-ceiling.js'

interface Step {
  context: number
  stop: string
  read: GitRead | null
  ends: boolean
}
interface Row {
  name: string
  excluded?: string[]
  steps: Step[]
}

const at = (head: string, uncommitted: string[] = []): GitRead => ({ head, uncommitted })
const CEILING = 150_000

const ROWS: Row[] = [
  {
    name: 'below the ceiling',
    steps: [
      { context: 60_000, stop: 'tool_use', read: null, ends: false },
      { context: 149_999, stop: 'tool_use', read: null, ends: false },
    ],
  },
  {
    name: 'the crossing message itself',
    steps: [{ context: 160_000, stop: 'tool_use', read: at('a'), ends: false }],
  },
  {
    name: 'no commit',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'tool_use', read: at('a'), ends: false },
    ],
  },
  {
    name: 'a commit with tool_use',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'tool_use', read: at('b'), ends: true },
    ],
  },
  {
    name: 'a commit with a lower context after the crossing',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 10_000, stop: 'tool_use', read: at('b'), ends: true },
    ],
  },
  {
    name: 'a commit with end_turn',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'end_turn', read: at('b'), ends: false },
    ],
  },
  {
    name: 'a commit with max_tokens',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'max_tokens', read: at('b'), ends: false },
    ],
  },
  {
    name: 'a commit with a dirty builder path',
    excluded: ['setup.log'],
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'tool_use', read: at('b', ['src/x.ts', 'setup.log']), ends: false },
    ],
  },
  {
    name: 'a commit with only an excluded path dirty',
    excluded: ['setup.log'],
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'tool_use', read: at('b', ['setup.log']), ends: true },
    ],
  },
  {
    name: 'a failed git read',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'tool_use', read: null, ends: false },
      { context: 171_000, stop: 'tool_use', read: at('b'), ends: true },
    ],
  },
  {
    name: 'a crossing read that failed, then a read that sets the reference',
    steps: [
      { context: 160_000, stop: 'tool_use', read: null, ends: false },
      { context: 170_000, stop: 'tool_use', read: at('b'), ends: false },
      { context: 171_000, stop: 'tool_use', read: at('b'), ends: false },
      { context: 172_000, stop: 'tool_use', read: at('c'), ends: true },
    ],
  },
  {
    name: 'a second end after a commit',
    steps: [
      { context: 160_000, stop: 'tool_use', read: at('a'), ends: false },
      { context: 170_000, stop: 'tool_use', read: at('b'), ends: true },
      { context: 180_000, stop: 'tool_use', read: at('c'), ends: false },
    ],
  },
]

describe('the ceiling decision', () => {
  it.each(ROWS)('$name', ({ steps, excluded = [] }) => {
    let state = startCeiling()
    steps.forEach((step, n) => {
      const out = decide(
        state,
        CEILING,
        { context: step.context, stopReason: step.stop },
        step.read,
        excluded,
      )
      expect(out.end, `step ${n}`).toBe(step.ends)
      state = out.state
    })
  })

  it('reads git only from the crossing on', () => {
    let state = startCeiling()
    expect(needsRead(state, CEILING, 149_999)).toBe(false)
    expect(needsRead(state, CEILING, 150_000)).toBe(true)
    state = decide(state, CEILING, { context: 150_000, stopReason: 'tool_use' }, at('a'), []).state
    expect(needsRead(state, CEILING, 1)).toBe(true)
  })

  it('keeps the reference from the crossing and the head it ended at', () => {
    let state = startCeiling()
    state = decide(state, CEILING, { context: 160_000, stopReason: 'tool_use' }, at('a'), []).state
    const out = decide(state, CEILING, { context: 170_000, stopReason: 'tool_use' }, at('b'), [])
    expect(out.state.reference).toBe('a')
    expect(out.head).toBe('b')
  })
})

interface NoteRow {
  name: string
  commits: number
  paths: number
  text: string | null
  says: string[]
  lacks: string[]
}

const long = `${'a'.repeat(2_000)}${'b'.repeat(4_000)}`
const NOTE_ROWS: NoteRow[] = [
  {
    name: 'nothing',
    commits: 0,
    paths: 0,
    text: null,
    says: ['No uncommitted path was found'],
    lacks: ['half written', 'last assistant message'],
  },
  {
    name: '3 commits, 2 paths, short text',
    commits: 3,
    paths: 2,
    text: 'short text',
    says: ['half written', 'short text', 'c1 subject 1'],
    lacks: ['and 0 more'],
  },
  {
    name: '100 commits',
    commits: 100,
    paths: 0,
    text: null,
    says: ['c100 subject 100'],
    lacks: [' more'],
  },
  {
    name: '130 commits and 130 paths',
    commits: 130,
    paths: 130,
    text: null,
    says: ['and 30 more'],
    lacks: ['c101 subject 101', 'p101'],
  },
  {
    name: 'a 6,000 character text',
    commits: 1,
    paths: 0,
    text: long,
    says: ['b'.repeat(4_000)],
    lacks: ['a'.repeat(30)],
  },
]

describe('the rollover note', () => {
  it.each(NOTE_ROWS)('$name', (row) => {
    const commits = Array.from({ length: row.commits }, (_, i) => ({
      sha: `c${i + 1}`,
      subject: `subject ${i + 1}`,
    }))
    const note = rolloverNote({
      commits,
      uncommitted: Array.from({ length: row.paths }, (_, i) => `p${i + 1}`),
      lastText: row.text,
      context: 170_000,
    })
    for (const s of row.says) expect(note).toContain(s)
    for (const s of row.lacks) expect(note).not.toContain(s)
  })

  it('lists the commits oldest first', () => {
    const note = rolloverNote({
      commits: [
        { sha: 'old', subject: 'first' },
        { sha: 'new', subject: 'second' },
      ],
      uncommitted: [],
      lastText: null,
      context: 1,
    })
    expect(note.indexOf('old first')).toBeLessThan(note.indexOf('new second'))
  })
})

describe('the ceiling git reads', () => {
  it('runs exactly the lock-free commands, in the worktree', async () => {
    const calls: { cmd: string; args: string[]; cwd: string | undefined }[] = []
    const read = await readGit('/wt', async (cmd, args, options) => {
      calls.push({ cmd, args, cwd: options?.cwd })
      return {
        code: 0,
        stdout: args.includes('status') ? ' M a.ts\0?? b.ts\0' : 'abc\n',
        stderr: '',
      }
    })
    expect(calls).toEqual([
      { cmd: 'git', args: ['rev-parse', 'HEAD'], cwd: '/wt' },
      {
        cmd: 'git',
        args: ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'],
        cwd: '/wt',
      },
    ])
    expect(read).toEqual({ head: 'abc', uncommitted: ['a.ts', 'b.ts'] })
  })

  it.each([
    ['a failing rev-parse', 'head'],
    ['a failing status', 'status'],
  ])('is null for %s', async (_name, failing) => {
    const read = await readGit('/wt', async (_cmd, args) =>
      args.includes(failing === 'head' ? 'rev-parse' : 'status')
        ? { code: 128, stdout: '', stderr: 'fatal' }
        : { code: 0, stdout: 'abc', stderr: '' },
    )
    expect(read).toBeNull()
  })

  it.each([
    ['nothing', '', []],
    ['a rename lists both paths', 'R  new.ts\0old.ts\0 M b.ts\0', ['new.ts', 'old.ts', 'b.ts']],
    ['a path with a space', '?? a b.ts\0', ['a b.ts']],
  ])('lists the paths of %s', (_name, out, paths) => {
    expect(statusPaths(out)).toEqual(paths)
  })
})
