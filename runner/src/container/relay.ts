// A run container's main process, `node relay.ts`, started as root by the container's image, and
// the runner's half of the way back to the board. Node runs this file with its own type
// stripping, so it imports nothing of the runner.
//
// In the container it takes the runner's user id (Linux), writes the git identity, forwards the
// board's port from the container's loopback, and runs the run's private Docker daemon. A
// request keeps its Host header, so the board sees the address it always sees.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, openSync, rmSync } from 'node:fs'
import { connect, createServer, type NetConnectOpts, type Server } from 'node:net'
import { resolve } from 'node:path'

/** Passes each connection of `server` on to `target`. */
function forward(target: NetConnectOpts): Server {
  return createServer((from) => {
    const to = connect(target)
    from.on('error', () => to.destroy())
    to.on('error', () => from.destroy())
    from.pipe(to).pipe(from)
  })
}

/**
 * On the runner's machine, for an engine that cannot reach its loopback: a unix socket, mounted
 * into the run's container, that leads to the board. No address another machine can reach.
 */
export async function serveSocket(path: string, host: string, port: number): Promise<Server> {
  rmSync(path, { force: true })
  const server = forward({ host, port })
  await new Promise<void>((done, failed) => {
    server.once('error', failed)
    server.listen(path, () => done())
  })
  chmodSync(path, 0o660)
  server.unref()
  return server
}

/** `unix:<path>`, or `<host>:<port>`. */
function targetOf(text: string): NetConnectOpts {
  if (text.startsWith('unix:')) return { path: text.slice('unix:'.length) }
  const at = text.lastIndexOf(':')
  return { host: text.slice(0, at), port: Number(text.slice(at + 1)) }
}

function main(env: NodeJS.ProcessEnv): void {
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { stdio: 'inherit' })
  const uid = env.BOARD_UID
  const gid = env.BOARD_GID
  if (uid && gid) {
    run('groupmod', '-o', '-g', gid, 'node')
    run('usermod', '-o', '-u', uid, '-g', gid, 'node')
    run('chown', '-R', `${uid}:${gid}`, '/home/node')
  }
  if (env.BOARD_GIT_NAME) run('git', 'config', '--system', 'user.name', env.BOARD_GIT_NAME)
  if (env.BOARD_GIT_EMAIL) run('git', 'config', '--system', 'user.email', env.BOARD_GIT_EMAIL)
  const port = Number(env.BOARD_FORWARD_PORT)
  if (port > 0 && env.BOARD_FORWARD_TARGET) {
    const target = targetOf(env.BOARD_FORWARD_TARGET)
    forward(target).listen(port, '127.0.0.1')
    forward(target)
      // A container without IPv6 has only the first listener.
      .on('error', () => undefined)
      .listen(port, '::1')
  }
  // What a stopped daemon left would keep a new one from starting.
  for (const stale of ['/var/run/docker.pid', '/var/run/docker.sock', '/var/run/docker'])
    rmSync(stale, { recursive: true, force: true })
  const log = openSync('/var/log/dockerd.log', 'a')
  const daemon = spawn('dockerd', [], { stdio: ['ignore', log, log] })
  const keep = setInterval(() => undefined, 60_000)
  process.on('SIGTERM', () => {
    clearInterval(keep)
    daemon.once('exit', () => process.exit(0))
    daemon.kill('SIGTERM')
    setTimeout(() => process.exit(0), 8_000)
  })
}

if (resolve(process.argv[1] ?? '') === import.meta.filename) main(process.env)
