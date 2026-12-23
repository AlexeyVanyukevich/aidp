import { posix } from 'node:path'
import {
  absolutePath,
  foldsCase,
  isInside,
  pathOf,
  relativeInside,
  samePath,
} from '@board/platform'
import { judgeAllowed } from '../allowed-files.js'
import { fenceMigration, sameMigrationContent } from '../migration-content.js'
import { PHASES } from '../phases/agents.js'
import { migrationOrder } from './migration-order.js'

/** `send` marks an allow that is written out to Claude Code, which otherwise refuses a `.claude/` write. */
export type Verdict = { allow: true; send?: true } | { allow: false; reason: string }

/** The two settings files at the worktree root load into a run's own Claude Code: a run never writes them. */
const CLOSED_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json']

function underClaude(relativePath: string, platform: NodeJS.Platform): boolean {
  const [first, ...rest] = relativePath.split('/')
  return rest.length > 0 && samePath('.claude', first ?? '', platform)
}

const RM_RF = 'rm -rf is not allowed in a run'
const PUSH = 'agents never push; the runner pushes when Verify passes'
const RESET_HARD = 'git reset --hard is not allowed in a run'
const ENV_REASON = '.env files hold secrets and are off limits'

/** The rules read off a command's text; `.env` ignores case where the platform's disk does. */
const commandRules = (platform: NodeJS.Platform): [RegExp, string][] => [
  [
    /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|(?:-r|--recursive)\s+(?:-f|--force)|(?:-f|--force)\s+(?:-r|--recursive))\b/,
    RM_RF,
  ],
  // cmd's `rmdir /s` and `del /s`, its switches glued or doubled as Git Bash passes them.
  [/\b(?:rmdir|rd)\b[^|;&]*?\/{1,2}s(?![\w.-])/i, RM_RF],
  [/\b(?:del|erase)\b[^|;&]*?\/{1,2}s(?![\w.-])/i, RM_RF],
  [/\bgit\s+push\b/, PUSH],
  [/\bgit\s+reset\s+--hard\b/, RESET_HARD],
  [
    new RegExp(
      /(?:^|[\s'"/=\\])\.env(?!\.example(?=$|[\s'";|&)]))(?:\.[\w.-]+)?(?=$|[\s'";|&)])/.source,
      foldsCase(platform) ? 'i' : '',
    ),
    ENV_REASON,
  ],
]

/** PowerShell started from Bash, and a recursive removal in the command it is given. */
const POWERSHELL = /\b(?:powershell|pwsh)(?:\.exe)?\b/i
const POWERSHELL_TREE_DELETION =
  /\b(?:Remove-Item|rm|ri|del|erase|rmdir|rd)\b[^|;&]*?\s-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?\b(?::\S*)?/i

/** Whether the command hands PowerShell a recursive removal: read from the PowerShell word on. */
function powershellDeletesTree(command: string): boolean {
  const at = command.search(POWERSHELL)
  return at !== -1 && POWERSHELL_TREE_DELETION.test(command.slice(at))
}

const HOOK_REASON =
  'git hooks are not to be skipped: the commit-msg hook must not be skipped. Fix the message and commit again.'

/** A word that runs git: `git`, `git.exe`, or either by a path; in any case where the OS ignores it. */
export function isGit(word: string, platform: NodeJS.Platform): boolean {
  return (
    foldsCase(platform) ? /^(?:.*[\\/])?git(?:\.exe)?$/i : /^(?:.*[\\/])?git(?:\.exe)?$/
  ).test(word)
}

/** Splits a shell command into words, quotes removed, so text inside a message is one word. */
function words(command: string): string[] {
  const out: string[] = []
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  let current = ''
  let last = 0
  for (const match of command.matchAll(pattern)) {
    const start = match.index ?? 0
    if (start > last && /\s/.test(command.slice(last, start))) {
      if (current !== '') out.push(current)
      current = ''
    }
    current += match[1] ?? match[2] ?? match[3] ?? ''
    last = start + match[0].length
  }
  if (current !== '') out.push(current)
  return out
}

/** Each simple command on its own, as words: a `;`, `&&` or `|` outside quotes ends one. */
function segmentsOf(command: string): string[][] {
  const segments: string[][] = [[]]
  for (const word of words(command.replace(/(&&|\|\||;|\|)/g, ' $1 '))) {
    if (/^(?:&&|\|\||;|\|)$/.test(word)) segments.push([])
    else segments.at(-1)?.push(word)
  }
  return segments
}

/**
 * `git push`, or `git reset` with `--hard`, by whatever word runs git, where the subcommand is
 * the word right after it. `optionsRuleBroken` covers global options before the subcommand.
 */
function gitRuleBroken(command: string, platform: NodeJS.Platform): string | null {
  for (const segment of segmentsOf(command)) {
    const git = segment.findIndex((w) => isGit(w, platform))
    if (git === -1) continue
    const sub = segment[git + 1]
    if (sub === 'push') return PUSH
    if (sub === 'reset' && segment.slice(git + 2).includes('--hard')) return RESET_HARD
  }
  return null
}

/** git's global options that take the next word as their value. */
const VALUED_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--attr-source',
  '--super-prefix',
  '--shallow-file',
])

/**
 * One shell word: quoted parts, `\"…\"` as inside an outer quoted string, backslash pairs and
 * bare text, joined. A quote with no partner is text.
 */
const SHELL_WORD =
  /(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\"(?:[^"\\]|\\[^"])*\\"|\\[\s\S]|[^\s;&|"'\\]+|["'\\])+/
    .source

/** A word's quoted parts and backslash pairs; a pair is kept whole, for Windows paths. */
const QUOTED = /"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|\\"((?:[^"\\]|\\[^"])*)\\"|(\\[\s\S])/g

const unquoted = (word: string): string => word.replace(QUOTED, '$1$2$3$4')

/** The word at a position, and the position after it; null where the command has no more. */
type WordAt = (position: number) => { text: string; next: number } | null

/**
 * The position of the subcommand: past git's global options and their values from `position`.
 * Null where an earlier walk already passed, so that one command is walked only once.
 */
function pastOptions(position: number, wordAt: WordAt, walked: Set<number>): number | null {
  let at = position
  for (;;) {
    if (walked.has(at)) return null
    const word = wordAt(at)
    if (word === null || !word.text.startsWith('-')) return at
    walked.add(at)
    at = word.next
    if (VALUED_OPTIONS.has(word.text)) at = wordAt(at)?.next ?? at
  }
}

/** The plain reading: every word of a simple command that runs git, `--hard` anywhere after. */
function plainOptionsRuleBroken(command: string, platform: NodeJS.Platform): string | null {
  const commands: string[][] = [[]]
  // A single `&` matches neither part: it ends a word, not a command.
  for (const [, separator, word] of command.matchAll(
    new RegExp(`(&&|\\|\\||[;|])|(${SHELL_WORD})`, 'g'),
  )) {
    if (separator !== undefined) commands.push([])
    else commands.at(-1)?.push(unquoted(word ?? ''))
  }
  for (const words of commands) {
    const wordAt: WordAt = (i) => {
      const text = words[i]
      return text === undefined ? null : { text, next: i + 1 }
    }
    const lastHard = words.lastIndexOf('--hard')
    const walked = new Set<number>()
    for (const [i, word] of words.entries()) {
      if (!isGit(word, platform)) continue
      const sub = pastOptions(i + 1, wordAt, walked)
      if (sub === null) continue
      if (words[sub] === 'push') return PUSH
      if (words[sub] === 'reset' && lastHard > sub) return RESET_HARD
    }
  }
  return null
}

/**
 * The text reading, for quotes and subshells: each `git` in the raw text, its global options,
 * then `push`, or `reset` with `--hard` right after it.
 */
function textOptionsRuleBroken(command: string): string | null {
  const word = new RegExp(`\\s*(${SHELL_WORD})`, 'y')
  const wordAt: WordAt = (position) => {
    word.lastIndex = position
    const match = word.exec(command)
    return match === null ? null : { text: unquoted(match[1] ?? ''), next: word.lastIndex }
  }
  const subcommand = /\s*(?:(push)(?![\w.-])|reset\s+--hard(?![\w.-]))/y
  const walked = new Set<number>()
  for (const git of command.matchAll(/(?<![\w.-])git(?=\s)/g)) {
    const at = pastOptions(git.index + git[0].length, wordAt, walked)
    if (at === null) continue
    subcommand.lastIndex = at
    const match = subcommand.exec(command)
    if (match !== null) return match[1] === undefined ? RESET_HARD : PUSH
  }
  return null
}

/** The push and `reset --hard` rules with git's global options before the subcommand. */
function optionsRuleBroken(command: string, platform: NodeJS.Platform): string | null {
  return plainOptionsRuleBroken(command, platform) ?? textOptionsRuleBroken(command)
}

/** `git commit` that skips the hooks: with --no-verify or -n, or under -c core.hooksPath. */
export function skipsCommitHook(command: string, platform: NodeJS.Platform): boolean {
  return segmentsOf(command).some((segment) => {
    const git = segment.findIndex((w) => isGit(w, platform))
    if (git === -1) return false
    const rest = segment.slice(git + 1)
    const commit = rest.indexOf('commit')
    if (commit === -1) return false
    for (let i = 0; i < commit; i++) {
      const w = rest[i] ?? ''
      const config = w === '-c' ? (rest[i + 1] ?? '') : w.startsWith('-c') ? w.slice(2) : ''
      if (/^core\.hookspath(?:=|$)/i.test(config)) return true
    }
    const options = rest.slice(commit + 1)
    for (let i = 0; i < options.length; i++) {
      const w = options[i] ?? ''
      if (w === '--') break
      // The value of a message option is text, never an option.
      if (w === '-m' || w === '--message' || w === '-F' || w === '-C' || w === '-c') {
        i += 1
        continue
      }
      if (w.startsWith('--')) {
        if (w === '--no-verify') return true
        continue
      }
      if (w.startsWith('-') && w.length > 1) {
        // A cluster: letters up to a message option, whose rest or next word is its value.
        for (const letter of w.slice(1)) {
          if (letter === 'n') return true
          if ('mFCc'.includes(letter)) break
        }
        if (/^-[a-zA-Z]*[mFCc]$/.test(w)) i += 1
      }
    }
    return false
  })
}

/** A linked project: its read-only checkout, and the owner's working copy a run must not use. */
export interface LinkedPath {
  key: string
  repo_path: string
  path: string
}

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob'])

/** The file in a pull request review's run directory that holds the whole diff. */
export const PR_DIFF = 'pr.diff'

/** The file beside it that holds the pull request run's test output. */
export const PR_TEST_OUTPUT = 'pr-test-output.txt'

/**
 * How the guard reads a path a call names: Git Bash's spelling read on Windows, made absolute
 * against the call's directory, then canonical (`ctx.canonical`). Null when it has no canonical
 * form, which every check refuses: the guard fails closed.
 */
type Resolve = (raw: string) => string | null

/**
 * The spellings a command may give `path` in: as stored, and on Windows with either separator,
 * with `\` doubled as inside double quotes, and as Git Bash's `/x/…`.
 */
function spellings(path: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [path]
  const slashed = path.replaceAll('\\', '/')
  const backslashed = path.replaceAll('/', '\\')
  const drive = /^([a-zA-Z]):\//.exec(slashed)
  return [
    path,
    slashed,
    backslashed,
    backslashed.replaceAll('\\', '\\\\'),
    ...(drive === null ? [] : [`/${(drive[1] ?? '').toLowerCase()}/${slashed.slice(3)}`]),
  ]
}

/**
 * Whether `command` names `path` as a whole path, not as the start of a longer name, in any of
 * its spellings, in any case where the platform ignores it.
 */
function mentions(command: string, path: string, platform: NodeJS.Platform): boolean {
  const fold = (text: string) => (foldsCase(platform) ? text.toLowerCase() : text)
  const text = fold(command)
  return spellings(path, platform).some((spelling) => {
    const base = fold(spelling).replace(/[\\/]+$/, '')
    if (base === '') return false
    for (let at = text.indexOf(base); at !== -1; at = text.indexOf(base, at + 1)) {
      if (!/[\w.-]/.test(text.charAt(at + base.length))) return true
    }
    return false
  })
}

/** The linked rules for one tool call, or null when none applies. */
function linkedVerdict(
  input: { tool_name: string; tool_input: Record<string, unknown> },
  linked: LinkedPath[],
  read: Resolve,
  platform: NodeJS.Platform,
): Verdict | null {
  const pointer = (l: LinkedPath) =>
    `${l.key}'s working copy is not for runs to use; read its checkout at ${l.path}`
  if (input.tool_name === 'Bash') {
    const command = typeof input.tool_input.command === 'string' ? input.tool_input.command : ''
    const hit = linked.find((l) => mentions(command, l.repo_path, platform))
    return hit === undefined ? null : deny(pointer(hit))
  }
  const isRead = READ_TOOLS.has(input.tool_name)
  if (!isRead && !FILE_TOOLS.has(input.tool_name)) return null
  const candidates = isRead
    ? [input.tool_input.file_path, input.tool_input.path, input.tool_input.pattern]
    : [input.tool_input.file_path, input.tool_input.notebook_path]
  for (const raw of candidates) {
    if (
      typeof raw !== 'string' ||
      (isRead && raw === input.tool_input.pattern && !absoluteSpelling(raw, platform))
    )
      continue
    const path = read(raw)
    if (path === null) return unresolved(raw)
    const named = (base: string) => isInside(read(base) ?? base, path, platform)
    for (const l of linked) {
      if (isRead) {
        if (named(l.repo_path)) return deny(pointer(l))
      } else if (named(l.path) || named(l.repo_path)) {
        return deny(
          `${l.key} is a linked project: its repository is read-only, and a run never changes it`,
        )
      }
    }
  }
  return null
}

/** Whether `raw` is an absolute path on the platform, Git Bash's `/d/…` included. */
function absoluteSpelling(raw: string, platform: NodeJS.Platform): boolean {
  return pathOf(platform).isAbsolute(raw) || /^\/[a-zA-Z](?:\/|$)/.test(raw)
}

/** The refusal of a path that has no canonical form: the guard cannot tell where it leads. */
const unresolved = (raw: string): Verdict =>
  deny(`the path \`${raw}\` cannot be resolved to a real location`)

/**
 * `.env` and `.env.<anything>` but the `.env.example` template, as `ENV_FILE` has it, ignoring case
 * on Windows and macOS. The template is still written only when the plan lists it by name.
 */
const envFile = (platform: NodeJS.Platform) =>
  foldsCase(platform) ? /^\.env(?!\.example$)(\..*)?$/i : /^\.env(?!\.example$)(\..*)?$/

/** A file name as Windows writes it: trailing dots and spaces are dropped there. */
const writtenName = (name: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? name.replace(/[. ]+$/, '') : name

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** The tools a model can send to the background, where `-p` loses them when its turn ends. */
const BACKGROUND_TOOLS = new Set(['Bash', 'Agent'])
const BACKGROUND =
  'Run it in the foreground: a command or agent left running in the background is lost when your turn ends. Give a long command a timeout instead.'

function deny(reason: string): Verdict {
  return { allow: false, reason }
}

/**
 * A path with a `migrations` segment whose file name does not start with `index.` (a registry).
 * On Windows and macOS the segment and the name are compared ignoring case, as their disks do.
 */
export function isMigration(relativePath: string, platform: NodeJS.Platform): boolean {
  const fold = (text: string) => (foldsCase(platform) ? text.toLowerCase() : text)
  const segments = relativePath.split('/').map(fold)
  return segments.includes('migrations') && !(segments.at(-1) ?? '').startsWith('index.')
}

function migrationReason(path: string, exists: boolean): string {
  return `${exists ? 'changing' : 'creating'} the migration \`${path}\` needs the owner's approval. Call request_approval with kind migration, the path in files, a summary of what it changes and whether its down step undoes it in question, and the whole file in context_md. context_md is the raw file, exactly as it will be written, with no Markdown code fence. Before asking, format the file as the project's formatter would, for example with \`npx prettier --stdin-filepath ${path}\` where the project uses prettier, and send that output. Once the migration is allowed, write that text with a single Write. Then end your turn.`
}

function contentReason(path: string, content: string): string {
  return `the content differs from the version the owner approved for the migration \`${path}\`. Write that version exactly, with a single Write, or ask again with kind migration and the whole new file. The approved version:\n\n${fenceMigration(content)}`
}

function spellingReason(approved: string): string {
  return `the approved migration is \`${approved}\`; write it at exactly that path, in that case, with a single Write of the approved content.`
}

function plannedReason(planned: string): string {
  return `the plan spells this path \`${planned}\`; write the file at exactly that path, in that case.`
}

function editReason(path: string): string {
  return `the migration \`${path}\` is approved and is written whole: use one Write of the approved content, not an edit.`
}

function orderReason(path: string, after: string): string {
  return `the migration \`${path}\` sorts too early: migrations apply in name order, and a new name must sort after \`${after}\`. Rename it so it does, and write it again. It needs no approval request.`
}

/** What a helper may call: it reads, and saves its one result. Nothing else. */
export const HELP_TOOLS: ReadonlySet<string> = new Set(PHASES.help.tools)

/** A path a helper's search or read names, when it names one. */
const READ_PATH_KEYS = ['file_path', 'path', 'notebook_path'] as const

/**
 * Claude Code saves a large tool result under `<config>/projects/`. Only a Read of the calling
 * session's own `tool-results` directory is allowed there; Grep and Glob never reach it, and no
 * other session's files are read. Null when the call names nothing under that directory.
 */
function savedResultsVerdict(
  input: { tool_name: string; tool_input: Record<string, unknown> },
  ctx: { configDir?: string; transcriptPath?: string; platform: NodeJS.Platform },
  read: Resolve,
): Verdict | null {
  if (ctx.configDir === undefined || !READ_TOOLS.has(input.tool_name)) return null
  const p = pathOf(ctx.platform)
  // Both sides canonical: no other case, short name or symlink reaches another session's files.
  const projects = read(p.join(ctx.configDir, 'projects'))
  const own =
    ctx.transcriptPath === undefined
      ? null
      : read(
          p.join(
            p.dirname(ctx.transcriptPath),
            p.basename(ctx.transcriptPath, '.jsonl'),
            'tool-results',
          ),
        )
  const refusal = deny(
    'only your own session’s saved tool results can be read, and only with Read, not Grep or Glob',
  )
  const under = (raw: string): boolean | null => {
    const path = read(raw)
    if (path === null || projects === null) return null
    return isInside(projects, path, ctx.platform)
  }
  const tool = input.tool_input
  if (input.tool_name === 'Read') {
    const raw = tool.file_path
    if (typeof raw !== 'string') return null
    const inProjects = under(raw)
    if (inProjects === null) return unresolved(raw)
    if (!inProjects) return null
    const path = read(raw)
    return own !== null && path !== null && isInside(own, path, ctx.platform)
      ? { allow: true }
      : refusal
  }
  const pattern = tool.pattern
  const paths = [
    tool.path,
    input.tool_name === 'Glob' &&
    typeof pattern === 'string' &&
    absoluteSpelling(pattern, ctx.platform)
      ? pattern
      : undefined,
  ]
  for (const raw of paths) {
    if (typeof raw !== 'string') continue
    const inProjects = under(raw)
    if (inProjects === null) return unresolved(raw)
    if (inProjects) return refusal
  }
  return null
}

export function decide(
  input: { tool_name: string; tool_input: Record<string, unknown> },
  ctx: {
    phase: string
    /** The plan's files and those the owner allowed since; null before there is a plan. */
    allowedFiles: string[] | null
    /** The board paused the run: nothing the agent does may change anything (spec §6). */
    paused: boolean
    /** Migrations the owner approved for this run; the guard reads them from the run directory. */
    approvedMigrations?: { path: string; content: string }[]
    /** The process's run directory (`BOARD_RUN_DIR`): the one file a helper reads there is `pr.diff`. */
    runDir?: string
    /** The run's linked projects, from `linked.json`; absent when it has none. */
    linked?: LinkedPath[]
    /** The directory the last Bash call ended in: it only resolves a relative tool path. */
    cwd: string
    /** The run's worktree, resolved to its real path: the root every path is checked against. */
    worktree: string
    /** The canonical form of an absolute path (see `canonicalPath`), or null when it has none. */
    canonical: (path: string) => string | null
    exists: (path: string) => boolean
    /** File names directly in a migrations directory (relative path), here and on the base. */
    migrationSiblings?: (directory: string) => string[]
    /** Claude Code's configuration directory (see `configDir`); absent turns the saved-results rule off. */
    configDir?: string
    /** The hook input's `transcript_path`: where the session's saved results are found. */
    transcriptPath?: string
    /** Whose rules paths are judged by: the OS the runner is on (`process.platform`). */
    platform: NodeJS.Platform
  },
): Verdict {
  // Turned off for every process (CLAUDE_CODE_USE_POWERSHELL_TOOL=0); were it there, its commands
  // would pass every rule written for Bash.
  if (input.tool_name === 'PowerShell')
    return deny('Only Bash runs commands in a run; the PowerShell tool is not allowed.')
  if (ctx.paused) return deny('The run is paused; end your turn.')
  const platform = ctx.platform
  const read: Resolve = (raw) => ctx.canonical(absolutePath(raw, ctx.cwd, platform))
  const saved = savedResultsVerdict(input, ctx, read)
  if (saved !== null) return saved
  // The run directory's pull request files, read only by a pull request review.
  const prFiles =
    ctx.runDir === undefined
      ? []
      : [PR_DIFF, PR_TEST_OUTPUT].map((name) => read(pathOf(platform).join(ctx.runDir!, name)))
  const isPrFile = (path: string) =>
    prFiles.some((file) => file !== null && samePath(path, file, platform))
  if (ctx.phase !== 'help' && ctx.runDir !== undefined && READ_TOOLS.has(input.tool_name)) {
    // Without the files' place, no read can be told apart from them: the guard fails closed.
    if (prFiles.some((file) => file === null)) return unresolved(ctx.runDir)
    for (const key of READ_PATH_KEYS) {
      const raw = input.tool_input[key]
      if (typeof raw !== 'string') continue
      const path = read(raw)
      if (path === null) return unresolved(raw)
      if (isPrFile(path))
        return deny('pr.diff is for a pull request review only; so is pr-test-output.txt')
    }
  }
  if (ctx.phase === 'help') {
    if (!HELP_TOOLS.has(input.tool_name))
      return deny('a helper only reads and saves its result; it writes nothing and runs nothing')
    for (const key of READ_PATH_KEYS) {
      const raw = input.tool_input[key]
      if (typeof raw !== 'string') continue
      const path = read(raw)
      if (path === null) return unresolved(raw)
      // Exactly the diff and test output files of a pull request review, and nothing else of the run directory.
      if (isPrFile(path) && (input.tool_name === 'Read' || input.tool_name === 'Grep')) continue
      // The helper's working directory, and the linked checkouts its `linked.json` lists.
      const roots = [ctx.cwd, ...(ctx.linked ?? []).map((l) => l.path)]
      if (!roots.some((root) => isInside(read(root) ?? root, path, platform)))
        return deny('this path is outside the worktree')
    }
    return { allow: true }
  }
  // The model asks for the background itself (slice 3 spec, §3, fact 3).
  if (BACKGROUND_TOOLS.has(input.tool_name) && input.tool_input.run_in_background === true)
    return deny(BACKGROUND)
  const linkedRefusal = linkedVerdict(input, ctx.linked ?? [], read, platform)
  if (linkedRefusal !== null) return linkedRefusal
  if (input.tool_name === 'Bash') {
    const command = typeof input.tool_input.command === 'string' ? input.tool_input.command : ''
    for (const [pattern, reason] of commandRules(platform))
      if (pattern.test(command)) return deny(reason)
    if (powershellDeletesTree(command)) return deny(RM_RF)
    const gitRule = gitRuleBroken(command, platform) ?? optionsRuleBroken(command, platform)
    if (gitRule !== null) return deny(gitRule)
    if (skipsCommitHook(command, platform)) return deny(HOOK_REASON)
    return { allow: true }
  }

  if (!FILE_TOOLS.has(input.tool_name)) return { allow: true }
  const raw = input.tool_input.file_path ?? input.tool_input.notebook_path
  if (typeof raw !== 'string') return { allow: true }
  const absolute = absolutePath(raw, ctx.cwd, platform)
  // A `:` after the drive names a stream (`.env::$DATA`) or worse: never a plain file.
  if (platform === 'win32' && absolute.slice(2).includes(':')) return unresolved(raw)
  const canonical = ctx.canonical(absolute)
  if (canonical === null) return unresolved(raw)
  const relativePath = relativeInside(ctx.worktree, canonical, platform)
  if (relativePath === null) return deny('this path is outside the worktree')
  const p = pathOf(platform)
  const env = envFile(platform)
  if (
    [p.basename(absolute), p.basename(canonical)].some((name) =>
      env.test(writtenName(name, platform)),
    )
  )
    return deny('.env files hold secrets and are off limits')
  // Recognised in any case where the platform ignores case; written only in the approved one.
  const approvedEntry = (ctx.approvedMigrations ?? []).find((entry) =>
    samePath(entry.path, relativePath, platform),
  )
  if (approvedEntry !== undefined && approvedEntry.path !== relativePath)
    return deny(spellingReason(approvedEntry.path))
  const approved = approvedEntry !== undefined
  if (approvedEntry !== undefined && ctx.phase === 'build') {
    if (input.tool_name !== 'Write') return deny(editReason(relativePath))
    const written = input.tool_input.content
    if (typeof written !== 'string' || !sameMigrationContent(written, approvedEntry.content))
      return deny(contentReason(relativePath, approvedEntry.content))
    return { allow: true }
  }
  if (isMigration(relativePath, platform) && !approved) {
    const exists = ctx.exists(canonical)
    if (ctx.phase === 'build') {
      if (!exists && ctx.migrationSiblings !== undefined) {
        const order = migrationOrder(
          posix.basename(relativePath),
          ctx.migrationSiblings(posix.dirname(relativePath)),
        )
        if (order.tooEarly && order.after !== null)
          return deny(orderReason(relativePath, order.after))
      }
      return deny(migrationReason(relativePath, exists))
    } else if (input.tool_name === 'Write' && !exists) {
      return deny(
        'a new migration needs a person; finish without it and say in your report that one is needed',
      )
    }
  }
  const closedFile =
    ctx.phase === 'build'
      ? CLOSED_SETTINGS.find((file) => samePath(file, relativePath, platform))
      : undefined
  if (closedFile !== undefined)
    return deny(`\`${closedFile}\` is not written by a run; the owner edits it by hand.`)
  // A segment the worktree holds is already there: its canonical form has the disk's case.
  const held = (prefix: string): string | null => {
    const segments = prefix.split('/')
    return ctx.exists(p.join(ctx.worktree, ...segments)) ? (segments.at(-1) ?? null) : null
  }
  const listed =
    ctx.phase === 'build' && ctx.allowedFiles !== null
      ? judgeAllowed(relativePath, ctx.allowedFiles, platform, held)
      : null
  if (!approved && listed?.kind === 'respell') return deny(plannedReason(listed.planned))
  if (!approved && listed?.kind === 'none') {
    return deny(
      `\`${relativePath}\` is not in the plan. If the work needs it, call request_approval with kind out_of_plan, the files, and why. Then end your turn.`,
    )
  }
  // Claude Code refuses a `.claude/` write on its own; a path the plan or the owner lists is told to be allowed.
  if (
    ctx.phase === 'build' &&
    underClaude(relativePath, platform) &&
    (approved || listed?.kind === 'allowed')
  )
    return { allow: true, send: true }
  return { allow: true }
}

export function allowOutput(): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
  })
}

export function denyOutput(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })
}
