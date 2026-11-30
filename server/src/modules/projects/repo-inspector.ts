import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ConfigurationError, projectShell } from '@board/platform'

const run = promisify(execFile)

/** Whether a command's first word resolves; `no_shell` when no shell could be found to look. */
export type CommandAnswer = 'yes' | 'no' | 'no_shell'

export interface RepoInspector {
  inspect(path: string): Promise<{ isGitRepo: boolean; remotes: string[] }>
  /** Whether the first word of `command` resolves to something runnable from `cwd`. */
  commandExists(command: string, cwd: string): Promise<CommandAnswer>
}

const GITHUB = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i

export function matchesGithubRepo(remotes: string[], repo: string): boolean {
  const wanted = repo.toLowerCase()
  return remotes.some((remote) => {
    const match = GITHUB.exec(remote.trim())
    return match !== null && `${match[1]}/${match[2]}`.toLowerCase() === wanted
  })
}

/**
 * The shell a project's commands run in, as the runner finds it: `sh`, or Git for Windows' bash
 * on Windows. Found on every check, so a Git for Windows installed later is found.
 */
const serverShell = (): string =>
  projectShell({ platform: process.platform, env: process.env, whose: 'server' })

export function createRepoInspector(options: { shell?: () => string } = {}): RepoInspector {
  const shell = options.shell ?? serverShell
  return {
    async inspect(path) {
      try {
        const inside = await run('git', ['-C', path, 'rev-parse', '--is-inside-work-tree'], {
          windowsHide: true,
        })
        if (inside.stdout.trim() !== 'true') return { isGitRepo: false, remotes: [] }
        const { stdout } = await run('git', ['-C', path, 'remote', '-v'], { windowsHide: true })
        const remotes = stdout
          .split('\n')
          .map((line) => line.split(/\s+/)[1])
          .filter((url): url is string => url !== undefined && url !== '')
        return { isGitRepo: true, remotes: [...new Set(remotes)] }
      } catch {
        return { isGitRepo: false, remotes: [] }
      }
    },
    async commandExists(command, cwd) {
      const first = command.trim().split(/\s+/)[0]
      if (first === undefined || first === '') return 'no'
      let found: string
      try {
        found = shell()
      } catch (error) {
        if (error instanceof ConfigurationError) return 'no_shell'
        throw error
      }
      try {
        // `command -v` through the project's shell, so builtins, PATH lookups and ./scripts all
        // resolve the way they will when the runner runs the command.
        await run(found, ['-c', 'command -v "$1"', 'sh', first], { cwd, windowsHide: true })
        return 'yes'
      } catch {
        return 'no'
      }
    },
  }
}
