import { judgeAllowed } from './allowed-files.js'
import { isMigration } from './hooks/guard.js'
import { sameMigrationContent } from './migration-content.js'

/** Why a changed path is not allowed. */
export const DIFFERS = 'a migration that differs from the one the owner approved'

/** A path an entry matches only ignoring case, on a platform that ignores it. */
export const RESPELT = 'named in another case than the plan'

export type Reason =
  'not in the plan' | 'a migration the owner has not approved' | typeof DIFFERS | typeof RESPELT

export interface Violation {
  path: string
  reason: Reason
  /** The path is in the branch's net difference from the fork point, not only in the worktree. */
  committed: boolean
  /** For `RESPELT`: the spelling the path is to be renamed to. */
  planned?: string
  /** For `RESPELT`: git tracks the path, so it is renamed with `git mv`. */
  tracked?: boolean
}

export interface Changes {
  /** Paths the branch changes against the merge-base with `origin/<base>`. */
  committed: string[]
  /** Staged, unstaged and untracked paths. */
  uncommitted: string[]
  /** Uncommitted paths the runner's own commands wrote; a committed path is never excluded. */
  excluded: string[]
  allowed: string[]
  /** Every path the fork point holds. */
  forkPoint: string[]
  /** The uncommitted paths git does not track. */
  untracked: string[]
  approvedMigrations: { path: string; content: string }[]
  /** An approved path's file in the worktree, and at `HEAD`; null or absent when it has none. */
  worktreeFiles?: Record<string, string | null>
  headFiles?: Record<string, string | null>
}

/**
 * The worktree and `HEAD` copies of every approved migration among the changed paths, which
 * `violationsOf` compares with the approved content. A worktree copy that cannot be read counts
 * as missing; a failure to read `HEAD` throws, as a git failure does elsewhere in the gate.
 */
export async function readApprovedCopies(
  approved: { path: string }[],
  changedPaths: string[],
  readWorktree: (path: string) => string | null,
  readHead: (path: string) => Promise<string | null>,
): Promise<{
  worktreeFiles: Record<string, string | null>
  headFiles: Record<string, string | null>
}> {
  const changed = new Set(changedPaths)
  const worktreeFiles: Record<string, string | null> = {}
  const headFiles: Record<string, string | null> = {}
  for (const { path } of approved) {
    if (!changed.has(path)) continue
    worktreeFiles[path] = readWorktree(path)
    headFiles[path] = await readHead(path)
  }
  return { worktreeFiles, headFiles }
}

const differs = (approved: string, actual: string | null | undefined) =>
  actual === null || actual === undefined || !sameMigrationContent(actual, approved)

/** The leading segments of `path`, each as a path: `a`, `a/b`, `a/b/c`. */
const prefixes = (path: string): string[] => {
  const segments = path.split('/').filter((segment) => segment !== '')
  return segments.map((_, i) => segments.slice(0, i + 1).join('/'))
}

/**
 * What is already there for `judgeAllowed`: a segment the fork point holds, or one an entry of
 * the allowed list spells that way. In another case, only the fork point's spelling counts.
 */
function heldBy(forkPoint: string[], allowed: string[]): (prefix: string) => string | null {
  const held = forkPoint.flatMap(prefixes)
  const exact = new Set([...held, ...allowed.flatMap(prefixes)])
  const folded = new Map(held.map((prefix) => [prefix.toLowerCase(), prefix]))
  return (prefix) => {
    const found = exact.has(prefix) ? prefix : folded.get(prefix.toLowerCase())
    return found?.split('/').at(-1) ?? null
  }
}

/**
 * Each changed path once: a committed path is never excluded, an uncommitted one may be. A
 * migration is one by `platform`'s rules, as the guard counts it.
 */
export function violationsOf(changes: Changes, platform: NodeJS.Platform): Violation[] {
  const committed = new Set(changes.committed)
  const excluded = new Set(changes.excluded)
  const approved = new Map(changes.approvedMigrations.map((entry) => [entry.path, entry.content]))
  const paths = new Set([
    ...changes.committed,
    ...changes.uncommitted.filter((p) => !excluded.has(p)),
  ])
  const untracked = new Set(changes.untracked)
  const held = heldBy(changes.forkPoint, changes.allowed)
  const found: Violation[] = []
  for (const path of paths) {
    // The owner's approval of a migration covers its file, as it does at the PreToolUse guard.
    const content = approved.get(path)
    const listed = judgeAllowed(path, changes.allowed, platform, held)
    const reason: Reason | null =
      listed.kind === 'none' && content === undefined
        ? 'not in the plan'
        : isMigration(path, platform) && content === undefined
          ? 'a migration the owner has not approved'
          : content === undefined
            ? listed.kind === 'respell'
              ? RESPELT
              : null
            : differs(content, changes.worktreeFiles?.[path]) ||
                (committed.has(path) && differs(content, changes.headFiles?.[path]))
              ? DIFFERS
              : null
    if (reason === null) continue
    const violation: Violation = { path, reason, committed: committed.has(path) }
    if (reason === RESPELT && listed.kind === 'respell') {
      violation.planned = listed.planned
      violation.tracked = violation.committed || !untracked.has(path)
    }
    found.push(violation)
  }
  return found
}

/** The paths in `after` that `before` did not hold. */
export function newlyChanged(before: string[], after: string[]): string[] {
  const had = new Set(before)
  return after.filter((p) => !had.has(p))
}

const SAFE = /^[\w@%+=:,./-]+$/
const shell = (path: string) => (SAFE.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`)

/**
 * One line per file or folder to rename, top down and each once, both moves joined so that no
 * check sees the temporary name between them. `git mv` where a path git tracks lies there.
 */
function renameCommands(violations: Violation[]): string[] {
  const renames = new Map<string, { depth: number; parent: string[]; from: string; to: string }>()
  const tracked = new Set<string>()
  for (const { path, planned, tracked: known } of violations) {
    const from = path.split('/')
    const to = (planned ?? path).split('/')
    for (const [depth, name] of to.entries()) {
      const old = from[depth] ?? name
      if (old === name) continue
      const key = to.slice(0, depth + 1).join('/')
      renames.set(key, { depth, parent: to.slice(0, depth), from: old, to: name })
      if (known === true) tracked.add(key)
    }
  }
  return [...renames]
    .sort(([a, x], [b, y]) => x.depth - y.depth || (a < b ? -1 : 1))
    .map(([key, { parent, from, to }]) => {
      const at = (name: string) => shell([...parent, name].join('/'))
      const mv = tracked.has(key) ? 'git mv' : 'mv'
      const temporary = at(`rename-${from}`)
      return `${mv} ${at(from)} ${temporary} && ${mv} ${temporary} ${at(to)}`
    })
}

/** The text the builder reads, from the gate or the hook: every path, why, and how to undo it. */
export function formatViolations(violations: Violation[], mergeBase: string): string {
  const sorted = [...violations].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const lines = ['The build changed files the run does not allow:', '']
  for (const v of sorted)
    lines.push(`- \`${v.path}\` – ${v.reason} (${v.committed ? 'committed' : 'uncommitted'})`)
  const differing = sorted.filter((v) => v.reason === DIFFERS)
  const respelt = sorted.filter((v) => v.reason === RESPELT)
  const others = sorted.filter((v) => v.reason !== DIFFERS && v.reason !== RESPELT)
  if (others.length > 0) lines.push('', 'Undo each one, or ask for it:')
  const committed = others.filter((v) => v.committed)
  if (committed.length > 0) {
    lines.push(
      '',
      `A committed path: restore it to its content at the fork point, or remove it if the branch added it, and commit the undo.`,
    )
    for (const v of committed)
      lines.push(
        `- \`git checkout ${mergeBase} -- ${shell(v.path)}\`, or \`git rm ${shell(v.path)}\` for a file the branch added`,
      )
  }
  if (others.some((v) => !v.committed))
    lines.push(
      '',
      'An uncommitted path: delete the file if a command you ran generated it, or undo your change to it. Never commit it.',
    )
  if (differing.length > 0)
    lines.push(
      '',
      `A migration that differs from the one the owner approved: write the approved content again with one Write${differing.some((v) => v.committed) ? ' and commit it' : ''}, or call \`request_approval\` with kind \`migration\` and the whole new file. The approved version is in the \`<approved_migration>\` element of the Build handoff, and in the guard's refusal of a Write that differs.`,
    )
  if (respelt.length > 0) {
    lines.push(
      '',
      'Rename each file or folder named in another case than the plan to the planned spelling:',
      ...respelt.map((v) => `- \`${v.path}\` → \`${v.planned}\``),
      '',
      'Run each of these commands as written, one at a time and in this order:',
      ...renameCommands(respelt).map((command) => `- \`${command}\``),
    )
    const toCommit = respelt.filter((v) => v.committed).map((v) => `\`${v.path}\``)
    if (toCommit.length > 0)
      lines.push(
        '',
        `Then commit the rename of ${toCommit.join(', ')}; a committed path is reported until you do.`,
      )
  }
  if (others.length > 0)
    lines.push(
      '',
      'If the work needs a path, call `request_approval` with kind `out_of_plan`, the files, and why; for a migration, call it with kind `migration`. Then end your turn.',
    )
  return lines.join('\n')
}

/**
 * The `output` of the block a files-gate violation makes on the last attempts: the first line,
 * each path with its reason (sorted, the first 20), and what the owner can do about it.
 */
export function gateBlockOutput(
  violations: Violation[],
  attempt: number,
  noCommit: boolean,
): string {
  const sorted = [...violations].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const listed = sorted.slice(0, 20).map((v) => {
    const rename = v.planned === undefined ? '' : `, rename to ${v.planned}`
    return `${v.path} – ${v.reason}${rename} (${v.committed ? 'committed' : 'uncommitted'})`
  })
  const more = sorted.length - listed.length
  const instructions = [
    ...(sorted.some((v) => v.reason === RESPELT)
      ? [
          'Rename each path named in another case than the plan to the planned spelling, and commit the rename of a committed one, then Resume.',
        ]
      : []),
    ...(sorted.some((v) => v.reason !== RESPELT)
      ? [
          `${sorted.some((v) => v.reason === RESPELT) ? 'For the other paths: allow' : 'Allow'} each path the work needs with Allow files on this card, or undo it in the worktree (restore a committed path to the fork point and commit the undo, delete an uncommitted file), then Resume. A migration cannot be allowed there and must be undone.`,
        ]
      : []),
  ]
  return [
    `the build changed files the run does not allow, on attempt ${attempt}`,
    ...listed,
    ...(more > 0 ? [`and ${more} more`] : []),
    instructions.join('\n') +
      (noCommit
        ? ' The build made no commit: commit the work in the worktree before Resume, or Resume ends the run failed.'
        : ''),
  ].join('\n')
}
