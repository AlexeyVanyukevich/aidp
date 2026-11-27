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
//   fails until it finishes. SIGINT or SIGTERM reaches the daemon as SIGTERM, so it blocks its
//   run, and ends the loop: nothing starts after it.
// - Every other command ends with the child's own status.
//
// Node reads this whole file before it runs any of it, so a pull that rewrites it while the loop
// runs changes nothing until the next start.
import { spawn } from 'node:child_process'
import { constants } from 'node:os'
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
  // Empty, as a blank line in .env leaves it, is the default too.
  const waitSeconds = Number(process.env.BOARD_CLI_RETRY_SECONDS || '10')
  let restarted = false
  let stopping = false
  let wake = null
  const stop = () => {
    stopping = true
    current?.kill('SIGTERM')
    wake?.()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  for (;;) {
    const status = await runner(['daemon', ...rest])
    if (stopping) process.exit(status)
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
    if (stopping) process.exit(143)
  }
}

if (command === 'guard') await guard()
else if (command === 'daemon') await daemon()
else process.exit(await runner([command, ...rest].filter((arg) => arg !== undefined)))
