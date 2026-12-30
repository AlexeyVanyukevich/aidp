// Stands in for `claude -p` in the scenario tests. It does what the script tells the named
// agent to do — through the same MCP server and the same hooks a real agent goes through —
// then replays a recorded stream, so usage and the result are real.
//
// The script maps each agent to its calls, each call a list of steps. `byTitle` maps a fragment
// of the task's title to a script of its own, so one script file serves several tasks. A
// session remembers its script and its task, so `--resume` plays the same agent's next call.
// The call counter of a title script is per task (the key of the handoff's <task> tag, from `id`
// or `key`) as well as per title and agent: a second task of one title starts at call 0. The
// default script's counter is per agent across tasks.
//
// A call that asks the board for an answer and is told to stop does: it replays the recorded
// paused process and exits. A `{ stubborn: true }` step after the question keeps calling tools
// instead, which the guard refuses, until the runner interrupts it.
//
// It reads stdin as Claude Code does under `--input-format stream-json`, and exits once the
// runner ends it.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { projectShell } from '@board/platform'

type Step =
  | { tool: string; args: Record<string, unknown> }
  | { edit: string; content: string }
  | { commit: string }
  | { bash: string; background?: boolean }
  | { sleep: number }
  /** Goes on once this file exists, so a test decides how long the call lasts. */
  | { waitForFile: string }
  | { exit: number }
  /** Ends the session with an error result carrying this text, as a usage limit does. */
  | { errorResult: string }
  | { stubborn: true }
  | { deaf: true }
type Script = Record<string, Step[][]> & { byTitle?: Record<string, Record<string, Step[][]>> }

const args = process.argv.slice(2)
// The runner's start check asks for the version before it claims anything.
if (args[0] === '--version') {
  process.stdout.write('2.1.332 (Claude Code)\n')
  process.exit(0)
}
const flag = (name: string) => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? '') : '')
const agent = flag('--agent')
const resumed = args.includes('--resume')
const sessionId = resumed ? flag('--resume') : flag('--session-id')

// As Claude Code reads them under `--agents <file>`: a wrong argument fails loudly.
if (!existsSync(flag('--agents'))) {
  process.stderr.write(`fake-claude: --agents names no file: ${flag('--agents')}\n`)
  process.exit(2)
}

// Stdin, as `--input-format stream-json` gives it: the prompt as the first user message, then
// whatever the runner sends, until it ends stdin.
// An interrupt is answered at once, as Claude Code answers one (AIDP-265's research): a control
// response, then a result of `error_during_execution` with its totals; the process exits 1 when
// stdin ends. A `{ deaf: true }` step ignores it, so the runner must end the tree.
const lines: string[] = []
let stdinEnded = false
let wake: (() => void) | null = null
let interrupted = false
let deaf = false
const STREAMS = join(import.meta.dirname, '../fixtures/stream')
createInterface({ input: process.stdin })
  .on('line', (line) => {
    let control: { type?: string; request_id?: string; request?: { subtype?: string } } = {}
    try {
      control = JSON.parse(line) as typeof control
    } catch {
      // Not JSON: kept as a line, as any other.
    }
    if (control.type === 'control_request' && control.request?.subtype === 'interrupt') {
      // Under its own key: a line with `agent` is counted as a call.
      if (process.env.FAKE_CLAUDE_LOG)
        appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ interrupted: agent })}\n`)
      if (deaf || interrupted) return
      interrupted = true
      const answer = { subtype: 'success', request_id: control.request_id, response: {} }
      process.stdout.write(`${JSON.stringify({ type: 'control_response', response: answer })}\n`)
      for (const recorded of readFileSync(join(STREAMS, 'interrupted.ndjson'), 'utf8').split(
        '\n',
      )) {
        if (recorded === '') continue
        const parsed = JSON.parse(recorded) as Record<string, unknown>
        parsed.session_id = sessionId
        process.stdout.write(`${JSON.stringify(parsed)}\n`)
      }
      return
    }
    lines.push(line)
    wake?.()
  })
  .on('close', () => {
    stdinEnded = true
    if (interrupted) process.exit(1)
    wake?.()
  })
async function nextLine(): Promise<string | null> {
  while (lines.length === 0 && !stdinEnded) await new Promise<void>((done) => (wake = done))
  return lines.shift() ?? null
}
const first = JSON.parse((await nextLine()) ?? '{}') as { message?: { content?: string } }
const prompt = first.message?.content ?? ''
const settings = JSON.parse(readFileSync(flag('--settings'), 'utf8')) as {
  hooks: Record<string, { hooks: { command: string; args?: string[] }[] }[]>
}

const scriptPath = process.env.FAKE_CLAUDE_SCRIPT!
const script = JSON.parse(readFileSync(scriptPath, 'utf8')) as Script
const statePath = `${scriptPath}.calls.json`
const state = existsSync(statePath)
  ? (JSON.parse(readFileSync(statePath, 'utf8')) as {
      calls: Record<string, number>
      sessions: Record<string, string | { chosen: string; task?: string }>
    })
  : { calls: {}, sessions: {} }

// Which script: the session's own on a resume; else the title's, from the handoff's <task> tag.
// A mockup run and a mockup help have no task: their own tags give the title and the key.
const OWN_TAG = /<(?:mockup_run|mockup_help) [^>]*>([^<]*)<\/(?:mockup_run|mockup_help)>/
const OWN_KEY = /<(?:mockup_run|mockup_help) [^>]*\bkey="([^"]*)"/
const hasTask = /<task [^>]*>/.test(prompt)
const title = hasTask
  ? (/<task [^>]*>([^<]*)<\/task>/.exec(prompt)?.[1] ?? '')
  : (OWN_TAG.exec(prompt)?.[1] ?? '')
const task = hasTask
  ? (/<task [^>]*\b(?:id|key)="([^"]*)"/.exec(prompt)?.[1] ?? '')
  : (OWN_KEY.exec(prompt)?.[1] ?? '')
// An older state file holds the script's name alone, with no task.
const remembered = state.sessions[sessionId]
const session = typeof remembered === 'string' ? { chosen: remembered, task: '' } : remembered
const picked = resumed
  ? { chosen: session?.chosen ?? 'default', task: session?.task ?? '' }
  : {
      chosen:
        Object.keys(script.byTitle ?? {}).find((fragment) => title.includes(fragment)) ?? 'default',
      task,
    }
const chosen = picked.chosen
state.sessions[sessionId] = picked
const scripts = chosen === 'default' ? script : (script.byTitle?.[chosen] ?? script)
const key = chosen === 'default' ? `default/${agent}` : `${chosen}/${picked.task}/${agent}`
const call = state.calls[key] ?? 0
state.calls[key] = call + 1
writeFileSync(statePath, JSON.stringify(state))
const steps = scripts[agent]?.[call] ?? scripts[agent]?.at(-1) ?? []

if (process.env.FAKE_CLAUDE_LOG)
  appendFileSync(
    process.env.FAKE_CLAUDE_LOG,
    `${JSON.stringify({ agent, resumed, prompt, max_budget_usd: flag('--max-budget-usd') })}\n`,
  )

/** A hook, run as Claude Code runs one in exec form: its `command` with its `args`, no shell. */
function hook(event: string, input: object): string {
  const entry = settings.hooks[event]?.[0]?.hooks[0]
  if (entry === undefined) return ''
  return spawnSync(entry.command, entry.args ?? [], {
    input: JSON.stringify({ cwd: process.cwd(), ...input }),
    encoding: 'utf8',
    env: process.env,
  }).stdout
}

const print = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`)

// A scenario sets this to have the process report a Claude Code version in its `init` line.
if (process.env.FAKE_CLAUDE_INIT_VERSION)
  print({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    claude_code_version: process.env.FAKE_CLAUDE_INIT_VERSION,
  })

/** A board tool, called as Claude Code calls one: the guard first, the event hook after. */
async function boardTool(tool: string, toolArgs: Record<string, unknown>): Promise<string | null> {
  const name = `mcp__board__${tool}`
  if (hook('PreToolUse', { tool_name: name, tool_input: toolArgs }).includes('"deny"')) {
    print({ type: 'system', subtype: 'fake_denied', tool: name })
    if (process.env.FAKE_CLAUDE_LOG)
      appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ agent, denied: name })}\n`)
    return null
  }
  const client = new Client({ name: 'fake-claude', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${process.env.BOARD_URL}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${process.env.BOARD_RUN_TOKEN}` } },
  })
  // The SDK's class and interface disagree under exactOptionalPropertyTypes; see mcp.routes.ts.
  await client.connect(transport as Transport)
  const result = await client.callTool({ name: tool, arguments: toolArgs })
  await client.close()
  const content = result.content as { type: string; text: string }[]
  print({ type: 'system', subtype: 'fake_tool', tool, is_error: result.isError === true })
  hook('PostToolUse', { tool_name: name, tool_input: toolArgs, tool_response: content })
  return content.map((c) => c.text).join('\n')
}

function replay(fixture: string): void {
  for (const line of readFileSync(
    join(import.meta.dirname, `../fixtures/stream/${fixture}.ndjson`),
    'utf8',
  ).split('\n')) {
    if (line === '') continue
    const parsed = JSON.parse(line) as Record<string, unknown>
    if ('session_id' in parsed) parsed.session_id = sessionId
    print(parsed)
  }
}

let paused = false
let errored = false
for (const step of steps) {
  if (interrupted) break
  if ('stubborn' in step) {
    // Told to end its turn, it goes on calling tools until the runner interrupts it.
    while (!interrupted) {
      await boardTool('log_step', { summary: 'still going' })
      await new Promise((done) => setTimeout(done, 100))
    }
    break
  }
  if ('deaf' in step) {
    // Ignores the interrupt, with a child of its own: only ending the tree ends both.
    deaf = true
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    })
    writeFileSync(join(process.env.BOARD_RUN_DIR ?? '.', 'deaf-child.pid'), String(child.pid))
    await new Promise(() => undefined)
  }
  if (paused) break
  if ('tool' in step) {
    const reply = await boardTool(step.tool, step.args)
    if (reply?.startsWith('Paused:') === true) paused = true
  } else if ('edit' in step) {
    const input = {
      tool_name: 'Edit',
      tool_input: { file_path: step.edit, old_string: '', new_string: step.content },
    }
    if (hook('PreToolUse', input).includes('"deny"')) {
      print({ type: 'system', subtype: 'fake_denied', path: step.edit })
      continue
    }
    mkdirSync(dirname(join(process.cwd(), step.edit)), { recursive: true })
    writeFileSync(join(process.cwd(), step.edit), step.content)
    hook('PostToolUse', { ...input, tool_response: {} })
  } else if ('bash' in step) {
    // Through the guard as Claude Code sends it; run only when allowed.
    const input = {
      tool_name: 'Bash',
      tool_input: { command: step.bash, ...(step.background ? { run_in_background: true } : {}) },
    }
    if (hook('PreToolUse', input).includes('"deny"')) {
      print({ type: 'system', subtype: 'fake_denied', tool: 'Bash' })
      if (process.env.FAKE_CLAUDE_LOG)
        appendFileSync(
          process.env.FAKE_CLAUDE_LOG,
          `${JSON.stringify({ agent, denied: 'Bash' })}\n`,
        )
      continue
    }
    // As Claude Code runs its Bash tool: Git Bash on Windows, never whatever `sh` PATH holds.
    execFileSync(projectShell({ platform: process.platform, env: process.env }), ['-c', step.bash])
    hook('PostToolUse', { ...input, tool_response: {} })
  } else if ('commit' in step) {
    execFileSync('git', ['add', '-A'])
    // Empty allowed: a call replayed for a second task of the same title (AIDP-195) may change
    // nothing, and a fake that crashed there would read to the runner as a dropped connection.
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', step.commit])
  } else if ('sleep' in step) {
    await new Promise((done) => setTimeout(done, step.sleep))
  } else if ('waitForFile' in step) {
    while (!interrupted && !existsSync(step.waitForFile))
      await new Promise((done) => setTimeout(done, 50))
  } else if ('exit' in step) {
    process.exit(step.exit)
  } else if ('errorResult' in step) {
    print({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      num_turns: 1,
      result: step.errorResult,
      session_id: sessionId,
    })
    errored = true
    break
  }
}

// The recorded stream that matches what the call did: a pause, a resumed process, or neither —
// the spec-writer's own for the spec-writer, the others' for every other agent. The helper, which
// once got the spec-writer's by also being Opus, replays the others' too. An interrupted call has
// written its result already.
const specWriter = agent === 'spec-writer'
if (!interrupted && !errored)
  replay(
    paused
      ? specWriter
        ? 'spec-1'
        : 'pause-1'
      : resumed
        ? specWriter
          ? 'spec-2'
          : 'pause-2'
        : specWriter
          ? 'spec-plain'
          : 'plain',
  )
// As Claude Code does after its result: it waits for more input until stdin ends.
while ((await nextLine()) !== null);
process.exit(interrupted ? 1 : 0)
