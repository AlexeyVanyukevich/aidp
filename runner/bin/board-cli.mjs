#!/usr/bin/env node
// The runner's one entry: `board-cli daemon`, and the hooks `board-cli guard` and
// `board-cli event <name>` that Claude Code runs as `node <this file> …`, with no shell. Plain
// JavaScript, so Node starts it without tsx on every OS; the runner's TypeScript is run in a
// child, `node --import <tsx's loader> runner/src/cli.ts`, found from this file's own place, so
// the working directory never matters.
//
// - `guard` exits 2 on any failure before the guard's own decision, this file's own included:
//   Claude Code lets a call go ahead on every exit but 2.
// - `daemon` runs the daemon in a loop. Exit 75 (its code moved) starts it again at once; 0 ends
//   the loop with 0; any other exit ends it with that status before the first restart, and after
//   one is logged and retried every BOARD_CLI_RETRY_SECONDS (10), since a pull caught half done
//   fails until it finishes. SIGINT, SIGTERM or (on Windows) SIGBREAK writes the stop request,
//   `runner.stop` in the runner's home,, which the daemon reads, so it blocks its run and exits; the
//   daemon is never killed. A request standing when the daemon exits, whoever wrote it, ends
//   the loop: nothing starts after it, and the request is removed.
// - Every other command ends with the child's own status.
//
// Node reads this whole file before it runs any of it, so a pull that rewrites it while the loop
// runs changes nothing until the next start.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { constants, homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [command, ...rest] = process.argv.slice(2)

/** The arguments that run the runner's TypeScript; throws when tsx cannot be found. */
function runnerArgs() {
  const here = dirname(fileURLToPath(import.meta.url))
  return ['--import', import.meta.resolve('tsx'), join(here, '..', 'src', 'cli.ts')]
}

let current = null

/** Runs `cli.ts` with `args` and resolves with its status; a start that fails resolves with 1. */
function runner(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...runnerArgs(), ...args], {
      stdio: 'inherit',
      windowsHide: true,
    })
    current = child
    child.on('error', () => resolve(1))
    child.on('exit', (code, signal) => {
      current = null
      resolve(code ?? 128 + (constants.signals[signal] ?? 0))
    })
  })
}

async function guard() {
  let status
  try {
    status = await runner(['guard'])
  } catch (error) {
    process.stderr.write(`board-cli guard: ${error instanceof Error ? error.message : error}\n`)
    status = 1
  }
  process.exit(status === 0 ? 0 : 2)
}

async function daemon() {
  // Here, not at the top: `guard` must reach its own exit 2 whatever fails to load.
  const { runnerHome, STOP_REQUEST } = await import('@board/platform')
  const request = join(runnerHome(process.env, homedir()), STOP_REQUEST)
  // A request left by a board that stopped before is not this one's.
  rmSync(request, { force: true })
  // Empty, as a blank line in .env leaves it, is the default too.
  const waitSeconds = Number(process.env.BOARD_CLI_RETRY_SECONDS || '10')
  let restarted = false
  let stopping = false
  let wake = null
  const requested = () => stopping || existsSync(request)
  /** Ends the loop once the daemon has exited, the request removed, with `status`. */
  const leave = (status) => {
    rmSync(request, { force: true })
    process.exit(status)
  }
  // The daemon is asked, never killed: it blocks its run, then exits (AIDP-265).
  const stop = () => {
    stopping = true
    try {
      mkdirSync(dirname(request), { recursive: true })
      writeFileSync(request, '')
    } catch {
      // Unwritten, the daemon is not asked. On macOS and Ubuntu a terminal's Ctrl-C reaches it
      // too; on Windows it runs hidden, in a console of its own, and hears none.
    }
    wake?.()
  }
  const signals =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
  for (const signal of signals) process.on(signal, stop)
  for (;;) {
    const status = await runner(['daemon', ...rest])
    if (requested()) leave(status)
    if (status === 75) {
      restarted = true
      continue
    }
    if (status === 0) process.exit(0)
    if (!restarted) process.exit(status)
    process.stderr.write(
      `board-cli: the runner's code did not start (exit ${status}); retrying in ${waitSeconds} s\n`,
    )
    await new Promise((done) => {
      wake = done
      setTimeout(done, waitSeconds * 1000)
    })
    wake = null
    if (requested()) leave(143)
  }
}

if (command === 'guard') await guard()
else if (command === 'daemon') await daemon()
else process.exit(await runner([command, ...rest].filter((arg) => arg !== undefined)))
