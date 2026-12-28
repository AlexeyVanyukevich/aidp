import { execFile } from 'node:child_process'
import { childEnv, unattendedEnv } from './child-env.js'

export type Exec = (
  cmd: string,
  args: string[],
  /** `unattended`: the command gets an environment in which nothing can prompt. */
  options?: { cwd?: string; input?: string; timeoutMs?: number; unattended?: boolean },
) => Promise<{ code: number; stdout: string; stderr: string }>

/** What a command stopped at its limit reports, after whatever it wrote. */
function stopped(written: string, limitMs: number): string {
  const separator = written === '' || written.endsWith('\n') ? '' : '\n'
  return `${written}${separator}The runner stopped this command: it did not finish within ${limitMs / 1000} s.`
}

/** Never rejects: a failing command is a result with a code, which callers decide about. */
export const realExec: Exec = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    const timeout = options.timeoutMs ?? 120_000
    const env = childEnv(process.env)
    const child = execFile(
      cmd,
      args,
      {
        cwd: options.cwd,
        timeout,
        maxBuffer: 50 * 1024 * 1024,
        env: options.unattended === true ? unattendedEnv(env) : env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
        // Only the time limit kills a child here; Node's own message has no word of it.
        const said =
          error?.killed === true
            ? stopped(stderr, timeout)
            : error !== null && stderr === ''
              ? error.message
              : stderr
        resolve({ code, stdout, stderr: said })
      },
    )
    if (options.input !== undefined) child.stdin?.end(options.input)
  })
