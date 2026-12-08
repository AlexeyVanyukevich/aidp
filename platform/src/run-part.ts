// One part of the board, as `./run dev` starts it: `node platform/src/run-part.ts <part>`, detached
// and hidden, its output appended to the part's log. It starts the part's npm script and exits with
// npm's code, so it is the part's root: the pid `./run` records, waits on and ends.
//
// It is here because on Windows a detached process has no console, and npm starts each script's
// cmd.exe without hiding it: started detached, npm would open a console window per part. Started
// by this launcher with `windowsHide`, npm gets one hidden console, which everything under it
// shares. On macOS and Ubuntu the launcher leads the part's process group.
//
// Loaded by plain Node through type stripping, like `run.ts`: erasable syntax, no relative imports
// at run time.
import { spawn } from 'node:child_process'
import type { Core, Part } from './run.js'

const SCRIPTS: Record<Part, string[]> = {
  server: ['run', '--workspace', 'server', 'dev'],
  web: ['run', '--workspace', 'web', 'dev'],
  runner: ['run', '--workspace', 'runner', 'daemon'],
}

/** npm's arguments for a part, or null for a name that is not one. */
export function partArgs(part: string): string[] | null {
  return Object.hasOwn(SCRIPTS, part) ? (SCRIPTS[part as Part] ?? null) : null
}

const fail = (text: string) => {
  process.stderr.write(`run-part: ${text}\n`)
  return 1
}

async function main(part: string): Promise<number> {
  const args = partArgs(part)
  if (args === null) return fail(`unknown part "${part}"; expected server, web or runner`)
  // charter 3.7.0's core has no type declarations (CHR-18): typed here by what is used of it.
  const specifier: string = 'charter/core/lib'
  const core: Pick<Core, 'startOf'> = await import(specifier)
  let start
  try {
    start = core.startOf('npm', args)
  } catch (error) {
    return fail((error as Error).message)
  }
  if (start === null) return fail('npm was not found')
  const child = spawn(start.file, start.args, {
    stdio: 'inherit',
    windowsHide: true,
    windowsVerbatimArguments: start.viaCmd,
  })
  return new Promise((done) => {
    child.on('error', (error) => done(fail(`npm could not be started: ${error.message}`)))
    child.on('exit', (code) => done(code ?? 1))
  })
}

if (import.meta.main) process.exitCode = await main(process.argv[2] ?? '')
