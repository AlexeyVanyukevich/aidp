// Records the stream fixtures in runner/tests/fixtures/stream/ from the real claude CLI, signed in
// with the owner's subscription: it refuses to run with ANTHROPIC_API_KEY set. Haiku, Sonnet and
// Opus, each process capped by --max-budget-usd. Re-run when Claude Code's output changes; never
// edit the fixtures by hand.
//
//   npm run record-stream --workspace runner -- [slice1|pauses|specs|all]    default: all
//   npm run record-stream --workspace runner -- limit start|refused|after    one step; never in all
//
// `slice1` records one plain process and one with a subagent. `pauses` records a session paused
// and resumed, and processes stopped by a signal with their resumes (slice 2 spec, §3). `specs`
// records an Opus spec-writer asking a batch, resumed with the answers, and one with nothing to
// ask (slice 3 spec, §13).
//
// `limit` records a session refused by a usage limit. The owner runs it when an account is
// refused; no test does. Its three steps run at different times, each its own invocation, in one
// fixed directory under the home directory that holds the session id between them: `start` runs
// a process with --session-id while requests are allowed, `refused` resumes it while the account
// is refused, `after` resumes it once the limit has reset. Each writes its own limit-*.ndjson.
//
// claude's output is written to a temporary directory first, outside the directory claude works
// in; only a copy scrubbed of the home directory reaches the fixtures, and the program exits 1 when
// the user name is still in one. Windows records `slice1` and `limit` only: see `refusal`.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { ConfigurationError, resolveExecutable } from '@board/platform'

export type Args =
  | { set: 'slice1' | 'pauses' | 'specs' | 'all' }
  | { set: 'limit'; step: 'start' | 'refused' | 'after' }

/** A command line the program does not take; its message is the usage to print. */
export class UsageError extends Error {}

const COMMAND = 'npm run record-stream --workspace runner --'
const USAGE_SETS = `usage: ${COMMAND} [slice1|pauses|specs|all]`
const USAGE_LIMIT = `usage: ${COMMAND} limit start|refused|after`

export function parseArgs(argv: string[]): Args {
  const set = argv[0] ?? 'all'
  if (set === 'slice1' || set === 'pauses' || set === 'specs' || set === 'all') return { set }
  if (set === 'limit') {
    const step = argv[1]
    if (step === 'start' || step === 'refused' || step === 'after') return { set, step }
    throw new UsageError(USAGE_LIMIT)
  }
  throw new UsageError(`${USAGE_SETS}\n${USAGE_LIMIT}`)
}

/** Why a set cannot be recorded on this platform, or `null` when it can. */
export function refusal(args: Args, platform: NodeJS.Platform): string | null {
  if (platform !== 'win32') return null
  if (args.set !== 'pauses' && args.set !== 'specs' && args.set !== 'all') return null
  return (
    `${args.set} does not record on Windows: term-1 and term-2 need a graceful SIGTERM, which ` +
    'Windows cannot send, and the specs recordings stream paths under the home directory in ' +
    'pieces, which cannot be scrubbed. On Windows, record slice1 and limit; record pauses and ' +
    'specs on macOS or Ubuntu.'
  )
}

export type Stop = { at: 'init' } | { at: 'text'; deltas: number }

/** `init`: at claude's init line. `text:N`: once one message has streamed N text deltas. */
export function parseStop(at: string): Stop {
  if (at === 'init') return { at }
  const match = /^text:([1-9][0-9]*)$/.exec(at)
  if (match?.[1] !== undefined) return { at: 'text', deltas: Number(match[1]) }
  throw new Error(`a stop is at init or text:N, with N above 0, not ${at}`)
}

/** The forms a recording can hold the home directory in, longest first. */
function homeForms(home: string, platform: NodeJS.Platform): string[] {
  const forms = new Set([home, JSON.stringify(home).slice(1, -1)])
  if (platform === 'win32') forms.add(home.replaceAll('\\', '/'))
  // Claude Code's project directory names a working directory this way.
  forms.add(home.replace(/[^A-Za-z0-9]/g, '-'))
  return [...forms].sort((a, b) => b.length - a.length)
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `text` with every form of the home directory replaced by `~`. */
export function scrub(text: string, home: string, platform: NodeJS.Platform): string {
  const forms = homeForms(home, platform).map(escapeRegExp).join('|')
  return text.replace(new RegExp(forms, platform === 'win32' ? 'gi' : 'g'), () => '~')
}

/** The names a scrubbed recording must not hold: the user's, and the home folder's own. */
export function namesToSearch(
  username: string,
  home: string,
  platform: NodeJS.Platform,
): { names: string[]; skipped: string[] } {
  const folder = (platform === 'win32' ? win32 : posix).basename(home)
  const all = [username]
  if (folder !== '' && folder.toLowerCase() !== username.toLowerCase()) all.push(folder)
  return {
    names: all.filter((name) => name.length >= 3),
    skipped: all.filter((name) => name !== '' && name.length < 3),
  }
}

interface StreamLine {
  type?: string
  subtype?: string
  parent_tool_use_id?: string | null
  event?: {
    type?: string
    index?: number
    delta?: { type?: string; text?: unknown; partial_json?: unknown; thinking?: unknown }
  }
}

function parseLine(line: string): StreamLine | null {
  try {
    const parsed = JSON.parse(line) as unknown
    return typeof parsed === 'object' && parsed !== null ? (parsed as StreamLine) : null
  } catch {
    return null
  }
}

/**
 * Where `text` holds one of `names`, case-insensitively: on a line, or in what a content block
 * streams joined across its delta lines, reported at the block's first line. A block one of whose
 * lines is already reported is not reported again.
 */
export function nameHits(text: string, names: string[]): { line: number; joined: boolean }[] {
  const lowered = names.map((name) => name.toLowerCase())
  const holds = (value: string) => {
    const lower = value.toLowerCase()
    return lowered.some((name) => lower.includes(name))
  }
  const lines = text.split('\n')
  const onLines = new Set<number>()
  lines.forEach((line, i) => {
    if (holds(line)) onLines.add(i + 1)
  })

  interface Block {
    first: number
    lines: number[]
    text: string
  }
  const inBlocks: number[] = []
  const open = new Map<string, Block>()
  const close = (block: Block) => {
    if (block.lines.some((line) => onLines.has(line))) return
    if (holds(block.text)) inBlocks.push(block.first)
  }
  lines.forEach((line, i) => {
    const parsed = parseLine(line)
    const event = parsed?.event
    if (parsed?.type !== 'stream_event' || typeof event?.index !== 'number') return
    const key = `${parsed.parent_tool_use_id ?? ''}|${event.index}`
    const at = i + 1
    if (event.type === 'content_block_start') {
      const before = open.get(key)
      if (before !== undefined) close(before)
      open.set(key, { first: at, lines: [at], text: '' })
    } else if (event.type === 'content_block_delta') {
      let block = open.get(key)
      if (block === undefined) {
        block = { first: at, lines: [], text: '' }
        open.set(key, block)
      }
      block.lines.push(at)
      const { text: said, partial_json: json, thinking } = event.delta ?? {}
      for (const part of [said, json, thinking]) if (typeof part === 'string') block.text += part
    } else if (event.type === 'content_block_stop') {
      const block = open.get(key)
      if (block === undefined) return
      block.lines.push(at)
      close(block)
      open.delete(key)
    }
  })
  for (const block of open.values()) close(block)

  return [
    ...[...onLines].map((line) => ({ line, joined: false })),
    ...inBlocks.map((line) => ({ line, joined: true })),
  ].sort((a, b) => a.line - b.line)
}

/** claude's environment: never the API, and the temporary directory in its long form. */
export function claudeEnv(env: NodeJS.ProcessEnv, longTmp: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase()
    if (upper !== 'TEMP' && upper !== 'TMP') out[key] = value
  }
  return { ...out, ANTHROPIC_API_KEY: '', TEMP: longTmp, TMP: longTmp }
}

const OUT = resolve(import.meta.dirname, '../tests/fixtures/stream')
const BOARD_STUB = join(import.meta.dirname, 'board-stub.mjs')

interface Recorder {
  claude: string
  /** The directory claude works in. */
  work: string
  /** Where claude's raw output goes, outside `work`. */
  raw: string
  env: NodeJS.ProcessEnv
  home: string
  /** The fixture files written so far, for the check. */
  written: string[]
}

interface RecordOptions {
  stop?: { signal: 'SIGTERM' | 'SIGKILL'; at: Stop }
  /** A fixture file for claude's stderr, scrubbed as the stream is. */
  stderr?: string
}

/** Runs claude once, writes the scrubbed stream to `<name>.ndjson`, and returns its exit code. */
async function record(
  r: Recorder,
  name: string,
  args: string[],
  options: RecordOptions = {},
): Promise<number> {
  const rawFile = join(r.raw, `${name}.ndjson`)
  const file = createWriteStream(rawFile)
  const cannotStart = (error: unknown) =>
    new Error(
      `CLAUDE_BIN=${r.claude}: cannot start it (${error instanceof Error ? error.message : String(error)}); set CLAUDE_BIN to the claude program`,
    )
  let child
  try {
    child = spawn(r.claude, args, {
      cwd: r.work,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: r.env,
      windowsHide: true,
    })
  } catch (error) {
    file.end()
    throw cannotStart(error)
  }
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))

  const { stop } = options
  let deltas = 0
  let sent = false
  const signal = () => {
    sent = true
    if (stop !== undefined) child.kill(stop.signal)
  }
  createInterface({ input: child.stdout }).on('line', (line) => {
    file.write(`${line}\n`)
    if (stop === undefined || sent) return
    const parsed = parseLine(line)
    if (parsed === null) return
    if (stop.at.at === 'init') {
      if (parsed.type === 'system' && parsed.subtype === 'init') signal()
      return
    }
    if (parsed.type !== 'stream_event') return
    if (parsed.event?.type === 'message_start') deltas = 0
    if (parsed.event?.type === 'content_block_delta' && parsed.event.delta?.type === 'text_delta')
      if (++deltas >= stop.at.deltas) signal()
  })

  const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (done, fail) => {
      child.on('error', (error) => fail(cannotStart(error)))
      child.on('close', (code, signalName) => done({ code, signal: signalName }))
    },
  ).finally(() => new Promise<void>((done) => file.end(done)))

  const text = readFileSync(rawFile, 'utf8')
  const out = join(OUT, `${name}.ndjson`)
  writeFileSync(out, scrub(text, r.home, process.platform))
  r.written.push(out)
  if (options.stderr !== undefined) {
    const stderrFile = join(OUT, options.stderr)
    writeFileSync(stderrFile, scrub(stderr, r.home, process.platform))
    r.written.push(stderrFile)
  }
  const lines = text.split('\n').length - 1
  const stopped = sent && stop !== undefined ? `, stopped with ${stop.signal}` : ''
  console.log(
    `recorded ${out} (${lines} lines, claude exited ${ended.code ?? ended.signal}${stopped})`,
  )
  return ended.code ?? 1
}

/** Like `record`, for a step whose failure ends the set. */
async function recordOrFail(r: Recorder, name: string, args: string[]): Promise<void> {
  const status = await record(r, name, args)
  if (status !== 0) throw new Error(`claude exited ${status} recording ${name}`)
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}`)
}

/** The models of a recording's last result line, as the recording's summary names them. */
function models(file: string): string {
  const results = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.includes('"type":"result"'))
  const found = [...(results.at(-1) ?? '').matchAll(/"(claude-[a-z0-9-]*)":\{/g)]
  return found.map((match) => match[1]).join(' ') || 'none'
}

function summarise(names: string[]): void {
  for (const name of names) {
    const file = join(OUT, `${name}.ndjson`)
    const lines = readFileSync(file, 'utf8').split('\n').length - 1
    console.log(`recorded ${file} (${lines} lines; models: ${models(file)})`)
  }
}

/** The flags of a plain Haiku process with no MCP server, as `slice1` and `limit` run it. */
function haiku(r: Recorder, prompt: string, extra: string[]): string[] {
  const mcp = join(r.work, 'mcp.json')
  writeFileSync(mcp, `${JSON.stringify({ mcpServers: {} })}\n`)
  return [
    '-p',
    prompt,
    '--model',
    'haiku',
    '--setting-sources',
    'project',
    '--mcp-config',
    mcp,
    '--strict-mcp-config',
    '--max-budget-usd',
    '0.10',
    '--include-partial-messages',
    '--output-format',
    'stream-json',
    '--verbose',
    ...extra,
  ]
}

/** An MCP config with the stand-in board, started by node from its absolute path. */
function boardConfig(r: Recorder): string {
  const mcp = join(r.work, 'mcp.json')
  const board = { type: 'stdio', command: 'node', args: [BOARD_STUB] }
  writeFileSync(mcp, `${JSON.stringify({ mcpServers: { board } })}\n`)
  return mcp
}

const READY = 'Reply with the single word ready.'

async function slice1(r: Recorder): Promise<void> {
  await recordOrFail(r, 'plain', haiku(r, READY, []))
  await recordOrFail(
    r,
    'subagent',
    haiku(
      r,
      "Call the echoer agent exactly once with the text 'ping', with run_in_background false, and wait for its answer. Then reply with the single word done.",
      [
        '--allowedTools',
        'Agent',
        '--agents',
        '{"echoer":{"description":"Echoes text back.","prompt":"Reply with the word pong and nothing else. Use no tools.","tools":["Read"],"model":"haiku"}}',
      ],
    ),
  )
}

async function pauses(r: Recorder): Promise<void> {
  // The runner's whole call, with a stand-in board and one role. The role's prompt asks for a
  // fixed last word, which shows in a resumed reply whether the role survived the resume.
  const flags = [
    '--agents',
    '{"worker":{"description":"Carries out the recording.","model":"sonnet","tools":["mcp__board__request_approval","mcp__board__note"],"prompt":"You are the worker. End every reply you write with the word KIWI on its own line."}}',
    '--agent',
    'worker',
    '--model',
    'sonnet',
    '--effort',
    'medium',
    '--permission-mode',
    'default',
    '--allowedTools',
    'mcp__board__request_approval,mcp__board__note',
    '--mcp-config',
    boardConfig(r),
    '--strict-mcp-config',
    '--setting-sources',
    'project',
    '--max-budget-usd',
    '0.50',
    '--include-partial-messages',
    '--output-format',
    'stream-json',
    '--verbose',
  ]
  const ask =
    "Call request_approval once, with the question 'Which colour should the button be?' and the options 'red' and 'blue'. Follow what the tool tells you."
  const answer = 'The owner answered: blue. Reply with one sentence.'
  const long =
    "Call note with the text 'one', then 'two', then 'three'. Then write a 300-word story about a lighthouse keeper."
  const again = 'You were interrupted. Reply with the single word done.'
  const text30 = parseStop('text:30')
  // Every step is recorded whatever claude's exit: several end by a signal, or fail, on purpose.
  let s = randomUUID()
  await record(r, 'pause-1', ['-p', ask, '--session-id', s, ...flags])
  await record(r, 'pause-2', ['-p', '--resume', s, answer, ...flags])

  for (const [stop, signal] of [
    ['term', 'SIGTERM'],
    ['kill', 'SIGKILL'],
  ] as const) {
    s = randomUUID()
    await record(r, `${stop}-1`, ['-p', long, '--session-id', s, ...flags], {
      stop: { signal, at: text30 },
    })
    await record(r, `${stop}-2`, ['-p', '--resume', s, again, ...flags])
  }

  s = randomUUID()
  await record(r, 'gone-1', ['-p', long, '--session-id', s, ...flags], {
    stop: { signal: 'SIGKILL', at: parseStop('init') },
  })
  await record(r, 'gone-2', ['-p', '--resume', s, again, ...flags], { stderr: 'gone.stderr' })

  s = randomUUID()
  await record(r, 'chain-1', ['-p', ask, '--session-id', s, ...flags])
  await record(r, 'chain-2', ['-p', '--resume', s, `The owner answered: blue. ${long}`, ...flags], {
    stop: { signal: 'SIGKILL', at: text30 },
  })
  await record(r, 'chain-3', ['-p', '--resume', s, again, ...flags])

  summarise([
    'pause-1',
    'pause-2',
    'term-1',
    'term-2',
    'kill-1',
    'kill-2',
    'gone-1',
    'gone-2',
    'chain-1',
    'chain-2',
    'chain-3',
  ])
}

async function specs(r: Recorder): Promise<void> {
  // The spec-writer's whole call, against a stand-in board and a repository with one small file
  // whose retries the description leaves open: how many, how far apart, which errors.
  const mcp = boardConfig(r)
  mkdirSync(join(r.work, 'src'), { recursive: true })
  writeFileSync(
    join(r.work, 'src/fetch-json.ts'),
    `export async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(\`\${url} answered \${response.status}\`)
  return (await response.json()) as T
}
`,
  )
  git(r.work, ['add', '-A'])
  git(r.work, ['-c', 'user.name=rec', '-c', 'user.email=rec@example.com', 'commit', '-qm', 'init'])
  const writer =
    'You write the spec for one task of a board, from its description and the code. Read the code the task touches first. Collect every question the description and the code leave open and ask them together, in one request_approval call with kind "questions": each with up to five options, the one you recommend, and what the owner needs to choose. Do not guess an answer. When the tool says the run is paused, end your turn at once; the answers arrive as your next message. Then save the spec with save_spec: sections Goal, Context, Requirements (R1, R2…), Acceptance criteria (AC1 (R1): Given … When … Then …), Out of scope, Constraints, and an empty Open questions. Finish with one paragraph.'
  const tools = 'Read,Grep,Glob,mcp__board__request_approval,mcp__board__save_spec'
  const agents = {
    'spec-writer': {
      description: 'Drafts a task’s spec.',
      model: 'opus',
      tools: tools.split(','),
      prompt: writer,
    },
  }
  const flags = [
    '--agents',
    JSON.stringify(agents),
    '--agent',
    'spec-writer',
    '--model',
    'opus',
    '--effort',
    'high',
    '--permission-mode',
    'default',
    '--allowedTools',
    tools,
    '--mcp-config',
    mcp,
    '--strict-mcp-config',
    '--setting-sources',
    'project',
    '--max-budget-usd',
    '2.00',
    '--include-partial-messages',
    '--output-format',
    'stream-json',
    '--verbose',
  ]
  const ask = `<task id="REC-1" phase="spec" attempt="1">Retry failed requests</task>
<description>fetchJson in src/fetch-json.ts gives up at the first failure. Make it retry.</description>
<return_format>Call save_spec until the lint is clean, then reply with one paragraph.</return_format>`
  const answers =
    'The owner answered your questions: take the option you recommended for each one. Save the spec now.'
  const plain = `<task id="REC-2" phase="spec" attempt="1">Rename fetchJson</task>
<description>Rename fetchJson in src/fetch-json.ts to getJson. Nothing else changes; there are no callers.</description>
<return_format>Call save_spec until the lint is clean, then reply with one paragraph.</return_format>`

  const s = randomUUID()
  await record(r, 'spec-1', ['-p', ask, '--session-id', s, ...flags])
  await record(r, 'spec-2', ['-p', '--resume', s, answers, ...flags])
  await record(r, 'spec-plain', ['-p', plain, '--session-id', randomUUID(), ...flags])
  summarise(['spec-1', 'spec-2', 'spec-plain'])
}

async function limit(r: Recorder, step: 'start' | 'refused' | 'after'): Promise<void> {
  const idFile = join(r.work, 'session-id')
  if (step === 'start') {
    writeFileSync(idFile, `${randomUUID()}\n`)
    await recordOrFail(
      r,
      'limit-start',
      haiku(r, READY, ['--session-id', readFileSync(idFile, 'utf8').trim()]),
    )
    return
  }
  if (!existsSync(idFile)) throw new Error(`run: ${COMMAND} limit start first`)
  const id = readFileSync(idFile, 'utf8').trim()
  const status = await record(r, `limit-${step}`, haiku(r, READY, ['--resume', id]))
  // A refused process exits 1; that is the recording, not a failure.
  if (status !== 0 && step !== 'refused')
    throw new Error(`claude exited ${status} recording limit-${step}`)
}

/** Checks every fixture written for the user name; false when one holds it. */
function check(r: Recorder): boolean {
  const { names, skipped } = namesToSearch(userInfo().username, r.home, process.platform)
  if (skipped.length > 0)
    console.log(
      `not searched for ${skipped.map((name) => JSON.stringify(name)).join(' or ')}: a name under three characters would match ordinary text`,
    )
  let clean = true
  for (const file of r.written) {
    for (const hit of nameHits(readFileSync(file, 'utf8'), names)) {
      clean = false
      console.error(
        `${file}:${hit.line}: holds the user name${hit.joined ? ', split across a streamed block' : ''}; the recording may hold the home directory in a form the scrub does not reach. Nothing was deleted: check it with git diff.`,
      )
    }
  }
  return clean
}

async function main(): Promise<number> {
  let args: Args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(error.message)
    return 1
  }
  const platform = process.platform
  const refused = refusal(args, platform)
  if (refused !== null) {
    console.error(refused)
    return 1
  }
  if (process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is set: recordings go through the subscription, not the API')
    return 1
  }
  let claude: string
  try {
    claude = resolveExecutable('CLAUDE_BIN', process.env.CLAUDE_BIN?.trim() || 'claude', {
      platform,
      env: process.env,
      whose: 'recorder',
    })
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    console.error(error.message)
    return 1
  }

  const longTmp = realpathSync.native(tmpdir())
  const temporary: string[] = []
  let work: string
  if (args.set === 'limit') {
    // A fixed directory: the steps run hours apart, so nothing here may delete it.
    work = join(homedir(), '.aidp', 'record-stream-limit')
    mkdirSync(work, { recursive: true })
  } else {
    work = realpathSync.native(mkdtempSync(join(longTmp, 'record-stream-')))
    temporary.push(work)
  }
  const raw = realpathSync.native(mkdtempSync(join(longTmp, 'record-stream-raw-')))
  temporary.push(raw)
  const r: Recorder = {
    claude,
    work,
    raw,
    env: claudeEnv(process.env, longTmp),
    home: homedir(),
    written: [],
  }

  let status = 0
  try {
    mkdirSync(OUT, { recursive: true })
    git(work, ['init', '-q'])
    if (args.set === 'limit') await limit(r, args.step)
    if (args.set === 'slice1' || args.set === 'all') await slice1(r)
    if (args.set === 'pauses' || args.set === 'all') await pauses(r)
    if (args.set === 'specs' || args.set === 'all') await specs(r)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    status = 1
  } finally {
    for (const directory of temporary) rmSync(directory, { recursive: true, force: true })
  }
  if (!check(r)) status = 1
  return status
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
