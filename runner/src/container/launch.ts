// Starts one process inside a run's container: `node launch.ts -- <program> <args>`. The first
// line of stdin is JSON, `{ env, temporaryHome }`, so what a process is given, secrets included,
// is in no `docker` command line. The rest of stdin is the process's own. Node runs this file
// with its own type stripping, so it imports nothing of the runner.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

const [program = '', ...args] = process.argv.slice(process.argv.indexOf('--') + 1)

function start(line: string, rest: Buffer): void {
  const { env, temporaryHome } = JSON.parse(line) as {
    env: Record<string, string>
    temporaryHome?: boolean
  }
  const home = temporaryHome === true ? mkdtempSync(join(tmpdir(), 'aidp-command-')) : null
  const child = spawn(program, args, {
    env: { ...process.env, ...env, ...(home === null ? {} : { BOARD_HOME: home }) },
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  const end = (code: number) => {
    if (home !== null) rmSync(home, { recursive: true, force: true })
    process.exit(code)
  }
  child.on('error', (error) => {
    process.stderr.write(`${program}: ${error.message}\n`)
    end(127)
  })
  child.on('close', (code, signal) =>
    end(code ?? 128 + (signal === null ? 0 : constants.signals[signal])),
  )
  child.stdin.on('error', () => undefined)
  if (rest.length > 0) child.stdin.write(rest)
  process.stdin.pipe(child.stdin)
}

let head = Buffer.alloc(0)
function read(chunk: Buffer): void {
  head = Buffer.concat([head, chunk])
  const end = head.indexOf('\n')
  if (end < 0) return
  process.stdin.off('data', read)
  process.stdin.pause()
  start(head.subarray(0, end).toString('utf8'), head.subarray(end + 1))
}
process.stdin.on('data', read)
