// One part of the board, as `./run dev` starts it: `node platform/src/run-part.ts <part>`, detached
// and hidden, its output appended to the part's log. It starts the part, the server and the web app
// through their npm scripts and the runner as `node runner/bin/board-cli.mjs daemon`, never through
// npm, so the daemon's own environment is the owner's; it exits with the part's code, so it is the
// part's root: the pid `./run` records, waits on and ends.
//
// It is here because on Windows a detached process has no console, and npm starts each script's
// cmd.exe without hiding it: started detached, npm would open a console window per part. Started
// by this launcher with `windowsHide`, npm gets one hidden console, which everything under it
// shares. On macOS and Ubuntu the launcher leads the part's process group.
//
// Loaded by plain Node through type stripping, like `run.ts`: erasable syntax, no relative imports
// at run time.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Core, Part } from './run.js'

/** How a part starts: npm with these arguments, or this Node with a path from the checkout. */
export interface PartCommand {
  via: 'npm' | 'node'
  args: string[]
}

const COMMANDS: Record<Part, PartCommand> = {
  server: { via: 'npm', args: ['run', '--workspace', 'server', 'dev'] },
  web: { via: 'npm', args: ['run', '--workspace', 'web', 'dev'] },
  runner: { via: 'node', args: ['runner/bin/board-cli.mjs', 'daemon'] },
}

/** How a part starts, or null for a name that is not one. */
export function partCommand(part: string): PartCommand | null {
  return Object.hasOwn(COMMANDS, part) ? (COMMANDS[part as Part] ?? null) : null
}

const fail = (text: string) => {
  process.stderr.write(`run-part: ${text}\n`)
  return 1
}

async function main(part: string): Promise<number> {
  const command = partCommand(part)
  if (command === null) return fail(`unknown part "${part}"; expected server, web or runner`)
  if (command.via === 'node') {
    const [script = '', ...rest] = command.args
    // The checkout is two levels above this file, whatever the working directory.
    const file = fileURLToPath(new URL(`../../${script}`, import.meta.url))
    return started(
      spawn(process.execPath, [file, ...rest], { stdio: 'inherit', windowsHide: true }),
      'node',
    )
  }
  const args = command.args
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
  return started(child, 'npm')
}

/** The part's own exit code, or 1 when it could not start. */
function started(child: ReturnType<typeof spawn>, what: string): Promise<number> {
  return new Promise((done) => {
    child.on('error', (error) => done(fail(`${what} could not be started: ${error.message}`)))
    child.on('exit', (code) => done(code ?? 1))
  })
}

if (import.meta.main) process.exitCode = await main(process.argv[2] ?? '')
