import { readLinked } from '../linked.js'

export interface ClaudeArgsInput {
  sessionId: string
  role: string
  model: string
  effort: string
  permissionMode: string
  tools: string[]
  /** The run directory's `agents.json`: the definitions, named by their file, never inlined. */
  agentsPath: string
  settingsPath: string
  mcpPath: string
  budgetUsd: number | null
  /** Linked checkouts the process may read outside its worktree: one `--add-dir` each. */
  addDirs?: string[]
  /** Continue `sessionId`, rather than start it. */
  resume?: boolean
}

/**
 * The spec's §6 call. `--setting-sources project` keeps the owner's plugins and hooks out, and
 * `--disable-slash-commands` the project's mirrored skills (AIDP-230). A resume repeats every flag: the role, its tools and its model survive it only so (slice 2
 * spec, §3, fact 4). The prompt is written to stdin as stream-json, and the agents are read from
 * their file, so the line stays under Windows' 32,767 characters (AIDP-265).
 */
export function buildClaudeArgs(input: ClaudeArgsInput): string[] {
  return [
    '-p',
    '--input-format',
    'stream-json',
    input.resume === true ? '--resume' : '--session-id',
    input.sessionId,
    '--agents',
    input.agentsPath,
    '--agent',
    input.role,
    '--model',
    input.model,
    '--effort',
    input.effort,
    '--permission-mode',
    input.permissionMode,
    '--allowedTools',
    input.tools.join(','),
    '--settings',
    input.settingsPath,
    '--mcp-config',
    input.mcpPath,
    '--strict-mcp-config',
    '--setting-sources',
    'project',
    '--disable-slash-commands',
    ...(input.addDirs ?? []).flatMap((dir) => ['--add-dir', dir]),
    ...(input.budgetUsd === null ? [] : ['--max-budget-usd', String(input.budgetUsd)]),
    '--include-partial-messages',
    '--output-format',
    'stream-json',
    '--verbose',
  ]
}

/** The checkouts `linked.json` lists in the run directory; none for a run without links. */
export function addDirsOf(runDir: string): string[] {
  return readLinked(runDir).map((checkout) => checkout.path)
}
