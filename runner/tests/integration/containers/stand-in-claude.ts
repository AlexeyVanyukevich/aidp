// Stands in for Claude Code inside a run's container, with Node alone: it reads the settings and
// MCP files the runner wrote, runs their hooks around each step as Claude Code does, and speaks
// stream-json. The prompt is its script, a JSON list of steps. It writes what happened to
// `stand-in.json` in the run directory.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

type Step =
  | { write: string; content: string }
  | { mcp: string }
  /** Ignores the interrupt, and leaves a child of its own that does too. */
  | { deaf: string }

const args = process.argv.slice(2)
if (args[0] === '--version') {
  process.stdout.write('2.1.0 (Claude Code)\n')
  process.exit(0)
}
const flag = (name: string) => args[args.indexOf(name) + 1] ?? ''
const sessionId = args.includes('--resume') ? flag('--resume') : flag('--session-id')
const read = (name: string) => JSON.parse(readFileSync(flag(name), 'utf8'))
const settings = read('--settings') as {
  hooks: Record<string, { hooks: { command: string; args: string[] }[] }[]>
}
const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`)

/** Every hook of `event`, given `input`; whether any refused. */
function hooks(event: string, input: object): { refused: boolean; said: string } {
  let refused = false
  let said = ''
  for (const hook of (settings.hooks[event] ?? []).flatMap((entry) => entry.hooks)) {
    const ran = spawnSync(hook.command, hook.args, {
      input: JSON.stringify({
        session_id: sessionId,
        cwd: process.cwd(),
        hook_event_name: event,
        ...input,
      }),
      encoding: 'utf8',
    })
    if (ran.status !== 0 || ran.stdout.includes('"deny"')) refused = true
    said += `${ran.stdout}${ran.stderr}`
  }
  return { refused, said }
}

/** One `tools/call` to the board's MCP server, as `mcp.json` addresses it. */
async function mcp(tool: string): Promise<number> {
  const { board } = (
    read('--mcp-config') as {
      mcpServers: { board: { url: string; headers: Record<string, string> } }
    }
  ).mcpServers
  const fill = (text: string) =>
    text.replace(/\$\{(\w+)\}/g, (_, name: string) => process.env[name] ?? '')
  const response = await fetch(fill(board.url), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...Object.fromEntries(Object.entries(board.headers).map(([k, v]) => [k, fill(v)])),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: {} },
    }),
  })
  return response.status
}

async function carry(steps: Step[]): Promise<void> {
  const report: { refused: { path: string; said: string }[]; mcp: number[] } = {
    refused: [],
    mcp: [],
  }
  const save = () =>
    writeFileSync(join(process.env.BOARD_RUN_DIR ?? '', 'stand-in.json'), JSON.stringify(report))
  for (const step of steps) {
    if ('write' in step) {
      const call = {
        tool_name: 'Write',
        tool_input: { file_path: step.write, content: step.content },
      }
      const before = hooks('PreToolUse', call)
      if (before.refused) report.refused.push({ path: step.write, said: before.said })
      else {
        writeFileSync(step.write, step.content)
        hooks('PostToolUse', { ...call, tool_response: {} })
      }
    } else if ('mcp' in step) {
      report.mcp.push(await mcp(step.mcp))
    } else {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
        process.on(signal, () => undefined)
      spawn('sh', ['-c', `trap '' INT TERM HUP; exec sleep ${step.deaf}`], {
        detached: true,
        stdio: 'ignore',
      }).unref()
      save()
      // Never ends of its own accord.
      await new Promise(() => setInterval(() => undefined, 60_000))
    }
  }
  save()
  say({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    result: 'done',
    total_cost_usd: 0.001,
    modelUsage: {},
  })
}

let started = false
createInterface({ input: process.stdin })
  .on('line', (line) => {
    const message = JSON.parse(line) as { type: string; message?: { content: string } }
    // A later line is the interrupt, which a deaf step ignores and no other step waits for.
    if (started || message.type !== 'user') return
    started = true
    say({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      claude_code_version: '2.1.0',
    })
    void carry(JSON.parse(message.message?.content ?? '[]') as Step[])
  })
  .on('close', () => process.exit(0))
