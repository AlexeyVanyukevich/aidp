import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import type { ContainerEngine, EngineResult } from '../../src/container/engine.js'

export interface FakeContainer {
  image: string
  running: boolean
  args: string[]
}

export interface FakeExec {
  container: string
  cwd: string
  argv: string[]
  env: Record<string, string>
}

const ok = (stdout = ''): EngineResult => ({ code: 0, stdout, stderr: '' })
const no = (stderr: string): EngineResult => ({ code: 1, stdout: '', stderr })

/**
 * A container engine that keeps what it is told in memory. An `exec` of a process is recorded and
 * handed to `onExec`, which says what host process stands in for it.
 */
export class FakeEngine implements ContainerEngine {
  os = 'linux'
  answers = true
  operatingSystem = 'Docker Desktop'
  readonly images = new Map<string, { id: string; hash: string }>()
  readonly registry = new Map<string, { id: string; hash: string }>()
  readonly containers = new Map<string, FakeContainer>()
  readonly volumes = new Set<string>()
  /** Every `docker` command, as its arguments. */
  readonly calls: string[][] = []
  readonly execs: FakeExec[] = []
  /** Commands that fail, by their first argument. */
  readonly failing = new Set<string>()
  private built = 0

  constructor(
    private readonly onExec: (exec: FakeExec) => {
      cmd: string
      args: string[]
      cwd?: string
      env?: NodeJS.ProcessEnv
    } = () => ({ cmd: process.execPath, args: ['-e', ''] }),
  ) {}

  run(args: string[]): Promise<EngineResult> {
    this.calls.push(args)
    return Promise.resolve(this.answer(args))
  }

  private answer(args: string[]): EngineResult {
    const [first, second] = args
    const last = args[args.length - 1] ?? ''
    if (this.failing.has(first ?? '')) return no(`${first} failed`)
    if (first === 'version') return this.answers ? ok(`${this.os}\n`) : no('cannot connect')
    if (first === 'info') return ok(`${this.operatingSystem}\n`)
    if (first === 'build') {
      const tag = args[args.indexOf('-t') + 1] ?? ''
      const label = args[args.indexOf('--label') + 1] ?? ''
      this.images.set(tag, { id: `sha256:built${++this.built}`, hash: label.split('=')[1] ?? '' })
      return ok()
    }
    if (first === 'image' && second === 'inspect') {
      const found = this.images.get(last)
      return found === undefined ? no('No such image') : ok(`${found.id} ${found.hash}\n`)
    }
    if (first === 'pull') {
      const found = this.registry.get(last)
      if (found === undefined) return no('not found')
      this.images.set(last, found)
      return ok()
    }
    if (first === 'inspect') {
      const found = this.containers.get(last)
      return found === undefined
        ? no('No such container')
        : ok(`${found.image} ${String(found.running)}\n`)
    }
    if (first === 'create') {
      const name = args[args.indexOf('--name') + 1] ?? ''
      const image = args[args.indexOf('--entrypoint') + 2] ?? ''
      this.containers.set(name, { image, running: false, args })
      this.volumes.add(name)
      return ok(name)
    }
    if (first === 'start' || first === 'stop') {
      const found = this.containers.get(last)
      if (found === undefined) return no('No such container')
      found.running = first === 'start'
      return ok()
    }
    if (first === 'rm') {
      this.containers.delete(last)
      return ok()
    }
    if (first === 'volume') {
      this.volumes.delete(last)
      return ok()
    }
    return ok()
  }

  spawn(args: string[]) {
    this.calls.push(args)
    const cwd = args[args.indexOf('-w') + 1] ?? ''
    const container = args[args.indexOf('-w') + 2] ?? ''
    const argv = args.slice(args.indexOf('--') + 1)
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const listeners = new PassThrough()
    let head = ''
    let started = false
    const onHead = (chunk: Buffer) => {
      head += chunk.toString('utf8')
      const end = head.indexOf('\n')
      if (end < 0 || started) return
      started = true
      stdin.off('data', onHead)
      const { env } = JSON.parse(head.slice(0, end)) as { env: Record<string, string> }
      const exec = { container, cwd, argv, env }
      this.execs.push(exec)
      const stand = this.onExec(exec)
      const child = spawn(stand.cmd, stand.args, {
        cwd: stand.cwd,
        env: stand.env ?? process.env,
        windowsHide: true,
      })
      child.stdin.on('error', () => undefined)
      child.stdin.write(head.slice(end + 1))
      stdin.pipe(child.stdin)
      child.stdout.pipe(stdout)
      child.stderr.pipe(stderr)
      child.on('close', (code) => {
        facade.emit('exit', code)
        facade.emit('close', code)
      })
    }
    const facade = Object.assign(listeners, {
      stdin,
      stdout,
      stderr,
      pid: undefined as number | undefined,
    })
    stdin.on('data', onHead)
    return facade as unknown as ReturnType<ContainerEngine['spawn']>
  }
}
