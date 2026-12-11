import { describe, expect, it } from 'vitest'
import {
  claudeEnv,
  nameHits,
  namesToSearch,
  parseArgs,
  parseStop,
  refusal,
  scrub,
  UsageError,
  type Args,
} from '../../scripts/record-stream.js'

// `standin` stands for the account name: never a word the recorded prompts or replies use.
const MAC = '/Users/standin'
const UBUNTU = '/home/standin'
const WINDOWS = String.raw`C:\Users\standin`

interface ScrubRow {
  name: string
  home: string
  platform: NodeJS.Platform
  text: string
  scrubbed: string
}

const SCRUB: ScrubRow[] = [
  {
    name: "macOS, as written: plain.ndjson's committed memory path",
    home: MAC,
    platform: 'darwin',
    text: '"memory_paths":{"auto":"/Users/standin/.claude/projects/-private-var-folders-j2-627r7jtd7qd035nkkszbwzfc0000gn-T-tmp-ftuISIrT3d/memory/"}',
    scrubbed:
      '"memory_paths":{"auto":"~/.claude/projects/-private-var-folders-j2-627r7jtd7qd035nkkszbwzfc0000gn-T-tmp-ftuISIrT3d/memory/"}',
  },
  {
    name: 'macOS, the project slug of a directory under the home directory',
    home: MAC,
    platform: 'darwin',
    text: '"auto":"/Users/standin/.claude/projects/-Users-standin--aidp-record-stream-limit/memory/"',
    scrubbed: '"auto":"~/.claude/projects/~--aidp-record-stream-limit/memory/"',
  },
  {
    name: 'macOS, another case is another directory',
    home: MAC,
    platform: 'darwin',
    text: '"cwd":"/users/STANDIN/x"',
    scrubbed: '"cwd":"/users/STANDIN/x"',
  },
  {
    name: 'Ubuntu, as written and as a slug',
    home: UBUNTU,
    platform: 'linux',
    text: '"cwd":"/home/standin/w","auto":"/home/standin/.claude/projects/-home-standin-w/memory/"',
    scrubbed: '"cwd":"~/w","auto":"~/.claude/projects/~-w/memory/"',
  },
  {
    name: 'Ubuntu, plain text on stderr',
    home: UBUNTU,
    platform: 'linux',
    text: 'No conversation found under /home/standin/.claude\n',
    scrubbed: 'No conversation found under ~/.claude\n',
  },
  {
    name: "Windows, the probe's working directory, JSON-escaped",
    home: WINDOWS,
    platform: 'win32',
    text: String.raw`"cwd":"C:\\Users\\standin\\AppData\\Local\\Temp\\tmp.ddn6eT"`,
    scrubbed: String.raw`"cwd":"~\\AppData\\Local\\Temp\\tmp.ddn6eT"`,
  },
  {
    name: "Windows, the probe's memory path, escaped and as a slug",
    home: WINDOWS,
    platform: 'win32',
    text: String.raw`"auto":"C:\\Users\\standin\\.claude\\projects\\C--Users-standin-AppData-Local-Temp-tmp-ddn6eT\\memory\\"`,
    scrubbed: String.raw`"auto":"~\\.claude\\projects\\~-AppData-Local-Temp-tmp-ddn6eT\\memory\\"`,
  },
  {
    name: 'Windows, as written (plain text on stderr)',
    home: WINDOWS,
    platform: 'win32',
    text: String.raw`cannot open C:\Users\standin\.claude\x`,
    scrubbed: String.raw`cannot open ~\.claude\x`,
  },
  {
    name: 'Windows, with forward slashes',
    home: WINDOWS,
    platform: 'win32',
    text: '"path":"C:/Users/standin/w"',
    scrubbed: '"path":"~/w"',
  },
  {
    name: 'Windows, in another case',
    home: WINDOWS,
    platform: 'win32',
    text: String.raw`"cwd":"c:\\users\\STANDIN\\w","auto":"c--users-STANDIN-w"`,
    scrubbed: String.raw`"cwd":"~\\w","auto":"~-w"`,
  },
  {
    name: 'no home directory: unchanged',
    home: WINDOWS,
    platform: 'win32',
    text: '{"type":"result","result":"ready"}\n',
    scrubbed: '{"type":"result","result":"ready"}\n',
  },
]

describe('scrub', () => {
  it.each(SCRUB)('$name', ({ home, platform, text, scrubbed }) => {
    expect(scrub(text, home, platform)).toBe(scrubbed)
  })
})

interface NamesRow {
  name: string
  username: string
  home: string
  platform: NodeJS.Platform
  names: string[]
  skipped: string[]
}

const NAMES: NamesRow[] = [
  {
    name: 'the home folder is the user name',
    username: 'standin',
    home: WINDOWS,
    platform: 'win32',
    names: ['standin'],
    skipped: [],
  },
  {
    name: 'the same in another case, on Windows',
    username: 'STANDIN',
    home: WINDOWS,
    platform: 'win32',
    names: ['STANDIN'],
    skipped: [],
  },
  {
    name: 'a domain profile folder',
    username: 'standin',
    home: String.raw`C:\Users\standin.CORP`,
    platform: 'win32',
    names: ['standin', 'standin.CORP'],
    skipped: [],
  },
  {
    name: 'a renamed account on Ubuntu',
    username: 'standin',
    home: '/home/other',
    platform: 'linux',
    names: ['standin', 'other'],
    skipped: [],
  },
  {
    name: 'a name under three characters',
    username: 'ab',
    home: '/Users/ab',
    platform: 'darwin',
    names: [],
    skipped: ['ab'],
  },
]

describe('namesToSearch', () => {
  it.each(NAMES)('$name', ({ username, home, platform, names, skipped }) => {
    expect(namesToSearch(username, home, platform)).toEqual({ names, skipped })
  })
})

/** One stream line of a content block event, as claude writes it. */
function event(
  type: 'content_block_start' | 'content_block_delta' | 'content_block_stop',
  index: number,
  delta?: Record<string, string>,
  parent: string | null = null,
): string {
  return JSON.stringify({
    type: 'stream_event',
    event: { type, index, ...(delta === undefined ? {} : { delta }) },
    parent_tool_use_id: parent,
  })
}

/** A block streaming `chunks`, each as its own delta line. */
function block(
  index: number,
  kind: 'partial_json' | 'text' | 'thinking',
  chunks: string[],
  parent: string | null = null,
): string[] {
  const type = { partial_json: 'input_json_delta', text: 'text_delta', thinking: 'thinking_delta' }
  return [
    event('content_block_start', index, undefined, parent),
    ...chunks.map((chunk) =>
      event('content_block_delta', index, { type: type[kind], [kind]: chunk }, parent),
    ),
    event('content_block_stop', index, undefined, parent),
  ]
}

/** A Read call's input on Windows, in chunks of three characters. */
const READ = JSON.stringify({ file_path: String.raw`C:\Users\standin\w\src\fetch-json.ts` })
const chunks = (text: string) => text.match(/[\s\S]{1,3}/g) ?? []

interface HitsRow {
  name: string
  lines: string[]
  hits: { line: number; joined: boolean }[]
}

const HITS: HitsRow[] = [
  {
    name: 'a name on one line',
    lines: ['{"type":"system"}', String.raw`{"cwd":"C:\\Users\\standin\\w"}`],
    hits: [{ line: 2, joined: false }],
  },
  {
    name: 'a Windows path split across partial_json chunks',
    lines: ['{"type":"system"}', ...block(1, 'partial_json', chunks(READ))],
    hits: [{ line: 2, joined: true }],
  },
  {
    name: 'a name split across text deltas',
    lines: block(0, 'text', ['The file is in ~/../sta', 'nd', 'in/w.']),
    hits: [{ line: 1, joined: true }],
  },
  {
    name: 'a name split across thinking deltas',
    lines: block(0, 'thinking', ['stan', 'din']),
    hits: [{ line: 1, joined: true }],
  },
  {
    name: 'two blocks interleaved under different parents, only one holding the name',
    lines: (() => {
      const mine = block(0, 'partial_json', chunks(READ), 'toolu_a')
      const other = block(0, 'text', ['sta', 'ble'], 'toolu_b')
      const out: string[] = []
      for (let i = 0; i < Math.max(mine.length, other.length); i++) {
        if (i < mine.length) out.push(mine[i] as string)
        if (i < other.length) out.push(other[i] as string)
      }
      return out
    })(),
    hits: [{ line: 1, joined: true }],
  },
  {
    name: 'a name whole on a delta line is reported once, by its line',
    lines: block(0, 'text', ['hello ', 'STANDIN', ' bye']),
    hits: [{ line: 3, joined: false }],
  },
  {
    name: 'no name',
    lines: ['{"type":"system"}', ...block(0, 'text', ['rea', 'dy'])],
    hits: [],
  },
]

describe('nameHits', () => {
  it.each(HITS)('$name', ({ lines, hits }) => {
    expect(nameHits(lines.join('\n') + '\n', ['standin'])).toEqual(hits)
  })
})

interface RefusalRow {
  args: Args
  platform: NodeJS.Platform
  refused: boolean
}

const SETS: Args[] = [
  { set: 'slice1' },
  { set: 'pauses' },
  { set: 'specs' },
  { set: 'all' },
  { set: 'limit', step: 'start' },
]
const REFUSED_ON_WINDOWS = new Set(['pauses', 'specs', 'all'])
const REFUSALS: RefusalRow[] = (['win32', 'darwin', 'linux'] as const).flatMap((platform) =>
  SETS.map((args) => ({
    args,
    platform,
    refused: platform === 'win32' && REFUSED_ON_WINDOWS.has(args.set),
  })),
)

describe('refusal', () => {
  it.each(REFUSALS)('$args.set on $platform: refused $refused', ({ args, platform, refused }) => {
    const message = refusal(args, platform)
    if (!refused) {
      expect(message).toBeNull()
      return
    }
    expect(message).toMatch(/SIGTERM/)
    expect(message).toMatch(/specs/)
    expect(message).toMatch(/slice1 and limit/)
    expect(message).toMatch(/macOS or Ubuntu/)
  })
})

interface ArgsRow {
  argv: string[]
  args?: Args
  error?: RegExp
}

const ARGS: ArgsRow[] = [
  { argv: [], args: { set: 'all' } },
  { argv: ['slice1'], args: { set: 'slice1' } },
  { argv: ['pauses'], args: { set: 'pauses' } },
  { argv: ['specs'], args: { set: 'specs' } },
  { argv: ['all'], args: { set: 'all' } },
  { argv: ['limit', 'start'], args: { set: 'limit', step: 'start' } },
  { argv: ['limit', 'refused'], args: { set: 'limit', step: 'refused' } },
  { argv: ['limit', 'after'], args: { set: 'limit', step: 'after' } },
  { argv: ['limit'], error: /^usage: .* limit start\|refused\|after$/ },
  { argv: ['limit', 'later'], error: /^usage: .* limit start\|refused\|after$/ },
  { argv: ['nope'], error: /^usage: .*\[slice1\|pauses\|specs\|all\]/ },
]

describe('parseArgs', () => {
  it.each(ARGS)('$argv', ({ argv, args, error }) => {
    if (error === undefined) {
      expect(parseArgs(argv)).toEqual(args)
      return
    }
    expect(() => parseArgs(argv)).toThrow(UsageError)
    expect(() => parseArgs(argv)).toThrow(error)
  })
})

const STOPS: { at: string; stop?: ReturnType<typeof parseStop> }[] = [
  { at: 'init', stop: { at: 'init' } },
  { at: 'text:30', stop: { at: 'text', deltas: 30 } },
  { at: 'text:0' },
  { at: 'text:x' },
  { at: 'text:1.5' },
  { at: 'nope' },
]

describe('parseStop', () => {
  it.each(STOPS)('$at', ({ at, stop }) => {
    if (stop === undefined) expect(() => parseStop(at)).toThrow(/init or text:N/)
    else expect(parseStop(at)).toEqual(stop)
  })
})

describe('claudeEnv', () => {
  it.each([
    { name: 'upper-case keys', temp: 'TEMP', tmp: 'TMP' },
    { name: 'mixed-case keys', temp: 'Temp', tmp: 'Tmp' },
  ])('$name: TEMP and TMP long, the API key empty', ({ temp, tmp }) => {
    const env = claudeEnv(
      { PATH: 'p', ANTHROPIC_API_KEY: 'k', [temp]: 'C:\\SHORT~1', [tmp]: 'C:\\SHORT~1' },
      'C:\\long',
    )
    expect(env).toEqual({ PATH: 'p', ANTHROPIC_API_KEY: '', TEMP: 'C:\\long', TMP: 'C:\\long' })
  })
})
