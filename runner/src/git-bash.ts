import { win32 } from 'node:path'
import { ConfigurationError } from './config.js'
import { envValue, realStat, resolveExecutable, type FileKind } from './executable.js'

interface Where {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  stat?: (file: string) => FileKind | null
}

const HOW =
  "install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe; Claude Code's Bash tool needs it too"

/** The Git for Windows directory a `git.exe` belongs to, whichever of its `bin` folders it is in. */
function gitRoot(git: string): string {
  const dir = win32.dirname(git)
  const parent = win32.dirname(dir)
  if (
    win32.basename(dir).toLowerCase() === 'bin' &&
    win32.basename(parent).toLowerCase() === 'mingw64'
  )
    return win32.dirname(parent)
  return parent
}

/**
 * Git for Windows' bash, which runs a project's setup and test commands on Windows: the file
 * `CLAUDE_CODE_GIT_BASH_PATH` names when it is set (as Claude Code itself reads it), otherwise the
 * `bin\bash.exe` of the Git for Windows the `git` on `PATH` belongs to. Refused, as a
 * configuration error, when it cannot be found: a set variable is never quietly replaced.
 */
export function gitBashPath(where: Where): string {
  const stat = where.stat ?? realStat
  const named = envValue(where.env, 'CLAUDE_CODE_GIT_BASH_PATH')?.trim()
  if (named !== undefined && named !== '') {
    if (stat(named) !== 'file')
      throw new ConfigurationError(
        `CLAUDE_CODE_GIT_BASH_PATH=${named}: does not exist; set it to Git for Windows' bash.exe, or unset it so the runner finds the bash beside git`,
      )
    return win32.normalize(named)
  }
  let git: string
  try {
    git = resolveExecutable('git', 'git', { platform: 'win32', env: where.env, stat })
  } catch {
    throw new ConfigurationError(`no Git for Windows bash: git is not on the runner's PATH; ${HOW}`)
  }
  const bash = win32.join(gitRoot(git), 'bin', 'bash.exe')
  if (stat(bash) !== 'file')
    throw new ConfigurationError(
      `no Git for Windows bash: ${bash} does not exist beside ${git}; ${HOW}`,
    )
  return bash
}

/**
 * The shell a project's setup and test commands run in, as `<shell> -c <command>`: `sh` on macOS
 * and Ubuntu, Git for Windows' bash on Windows. There is no `sh` fallback on Windows.
 */
export function projectShell(where: Where): string {
  return where.platform === 'win32' ? gitBashPath(where) : 'sh'
}
