/** What git shows of a worktree as a message ends: HEAD and the paths not committed. */
export interface GitRead {
  head: string
  uncommitted: string[]
}

/** A Build process's ceiling state; nothing passes from one process to the next (R5). */
export interface CeilingState {
  /** A message's context has reached the ceiling. */
  crossed: boolean
  /** HEAD as the crossing message ended, or the first read that succeeded after it. */
  reference: string | null
  /** The process was ended; it is never ended twice. */
  ended: boolean
}

export const startCeiling = (): CeilingState => ({ crossed: false, reference: null, ended: false })

export interface MessageEnd {
  context: number
  stopReason: string | null
}

/** Whether git is read as this message ends: from the crossing message on. */
export const needsRead = (state: CeilingState, ceiling: number, context: number): boolean =>
  !state.ended && (state.crossed || context >= ceiling)

/**
 * The decision of one message: whether the process ends, and the state after. A message ends the
 * process only after the crossing one, when it asks for a tool, HEAD moved since the reference and
 * the builder left no path uncommitted outside `excluded`. A failed read (null) leaves the process
 * running; the crossing message or a failed one never ends it.
 */
export function decide(
  state: CeilingState,
  ceiling: number,
  message: MessageEnd,
  read: GitRead | null,
  excluded: readonly string[],
): { state: CeilingState; end: boolean; head: string | null } {
  if (state.ended) return { state, end: false, head: null }
  if (!state.crossed) {
    if (message.context < ceiling) return { state, end: false, head: null }
    return {
      state: { ...state, crossed: true, reference: read?.head ?? null },
      end: false,
      head: null,
    }
  }
  if (read === null) return { state, end: false, head: null }
  if (state.reference === null)
    return { state: { ...state, reference: read.head }, end: false, head: null }
  const skip = new Set(excluded)
  const clean = read.uncommitted.every((path) => skip.has(path))
  const end = message.stopReason === 'tool_use' && read.head !== state.reference && clean
  return { state: end ? { ...state, ended: true } : state, end, head: end ? read.head : null }
}

export const NOTE_LIST_MAX = 100
export const NOTE_TEXT_MAX = 4_000

/** The note the next session is told after one ended at the context ceiling (R10). */
export function rolloverNote(input: {
  /** Oldest first. */
  commits: readonly { sha: string; subject: string }[]
  uncommitted: readonly string[]
  lastText: string | null
  context: number
}): string {
  const list = (items: readonly string[]) => [
    ...items.slice(0, NOTE_LIST_MAX),
    ...(items.length > NOTE_LIST_MAX ? [`and ${items.length - NOTE_LIST_MAX} more`] : []),
  ]
  const lines = [
    `The session before you ended at a context ceiling (${input.context} tokens) and you continue its work in a fresh session.`,
    'The commits on the branch since its merge-base with the base branch, oldest first:',
    ...(input.commits.length === 0
      ? ['none']
      : list(input.commits.map((c) => `${c.sha} ${c.subject}`))),
  ]
  if (input.uncommitted.length === 0) {
    lines.push('No uncommitted path was found.')
  } else {
    lines.push(
      'These paths were left uncommitted:',
      ...list(input.uncommitted),
      'The session was ended as it began a tool: a cut tool may have left them half written, or may have written them after the check. Check each one before you build on it.',
    )
  }
  if (input.lastText !== null && input.lastText !== '')
    lines.push('Its last assistant message, cut to its end:', input.lastText.slice(-NOTE_TEXT_MAX))
  lines.push('Continue from the first plan step the commits do not cover.')
  return lines.join('\n')
}

/** The git reads of the ceiling check, as `exec` runs them: the arguments are the rule (R4). */
export const HEAD_ARGS = ['rev-parse', 'HEAD'] as const
export const STATUS_ARGS = [
  '--no-optional-locks',
  'status',
  '--porcelain',
  '-z',
  '--untracked-files=all',
] as const

type ExecFn = (
  cmd: string,
  args: string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>

/** The paths `git status --porcelain -z` lists; a rename or copy lists both of its paths. */
export function statusPaths(out: string): string[] {
  const fields = out.split('\0')
  const paths: string[] = []
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i] ?? ''
    if (entry.length < 4) continue
    paths.push(entry.slice(3))
    if (/[RC]/.test(entry.slice(0, 2))) {
      const from = fields[i + 1]
      i += 1
      if (from !== undefined && from !== '') paths.push(from)
    }
  }
  return paths
}

/**
 * HEAD and the uncommitted paths of `worktree`, without a lock the builder's own git calls could
 * meet; null when either read fails.
 */
export async function readGit(worktree: string, exec: ExecFn): Promise<GitRead | null> {
  try {
    const head = await exec('git', [...HEAD_ARGS], { cwd: worktree, timeoutMs: 15_000 })
    if (head.code !== 0 || head.stdout.trim() === '') return null
    const status = await exec('git', [...STATUS_ARGS], { cwd: worktree, timeoutMs: 15_000 })
    if (status.code !== 0) return null
    return { head: head.stdout.trim(), uncommitted: statusPaths(status.stdout) }
  } catch {
    return null
  }
}
