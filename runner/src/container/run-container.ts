import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { BOARD_CHECKOUT } from '../child-env.js'
import type { Isolation } from '../contract.js'
import { realExec } from '../exec.js'
import { IsolationError, type ContainerEngine, type EngineProcess } from './engine.js'
import { resolveImage, type ImageOptions } from './image.js'
import { IN_CONTAINER, translatePaths } from './paths.js'
import { serveSocket } from './relay.js'

export interface RunContainerOptions {
  engine: ContainerEngine
  /** The runner's home: the run's session files and the marker of its container are under it. */
  home: string
  runId: string
  worktree: string
  runDir: string
  /** The run's linked checkouts, as they are when the container is made. */
  linked: () => readonly { key: string; path: string }[]
  isolation: Isolation
  boardUrl: string
  /** The runner's environment: the listed names' values are read from it. */
  env: NodeJS.ProcessEnv
  /**
   * A registered runner on a hosted board: its own Claude token, which is the container's Claude
   * Code credential, and what to say when it is blank. Absent on a local board, where each
   * Claude process is given its account's token instead.
   */
  hostedClaude?: { token: string; blankMessage: string }
  /** Who git says commits in the project's repository are by. */
  identity: () => Promise<{ name: string; email: string }>
  /** The runner's user and group, taken by the container's user; absent where mounts need none. */
  user?: { uid: number; gid: number }
  images?: ImageOptions
  /** Labels to add to the container and its volume, so a test can remove them. */
  labels?: Record<string, string>
}

const containerName = (runId: string) => `board-run-${runId}`
/** A run with a container has a file here, so a starting daemon knows which ones are its own. */
const markers = (home: string) => join(home, 'containers')
const SETUP_OWED = 'container-setup-owed'
const LAUNCH = `${IN_CONTAINER.runner}/src/container/launch.ts`
const RELAY = `${IN_CONTAINER.runner}/src/container/relay.ts`
const SOCKET = 'board.sock'
/** A unix socket's path is cut off above about this many bytes. */
const SOCKET_PATH_MAX = 104
const READY_TRIES = 60
const STOP_SECONDS = '10'

/** The values of the listed names, from the runner's environment. */
function listed(env: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, env[name] ?? '']))
}

/** What a Claude process in a container is given beyond the image's own environment. */
export function claudeEnv(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  vars: Record<string, string>,
  token: string,
): Record<string, string> {
  return {
    ...listed(env, names),
    ...vars,
    CLAUDE_CODE_OAUTH_TOKEN: token,
  }
}

/** What a setup or test command in a container is given: never the Claude token. */
export function commandEnv(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  extra: Record<string, string> = {},
): Record<string, string> {
  return { ...listed(env, names), ...extra }
}

/** The author git resolves in the first of `dirs` there is; the machine's own when none. */
export async function hostIdentity(dirs: string[]): Promise<{ name: string; email: string }> {
  const dir = dirs.find((candidate) => existsSync(candidate))
  const read = async (key: string) =>
    (
      await realExec('git', [...(dir === undefined ? [] : ['-C', dir]), 'config', '--get', key])
    ).stdout.trim()
  return { name: await read('user.name'), email: await read('user.email') }
}

/** A board on this machine's loopback, which a container reaches through a forwarder. */
function loopback(boardUrl: string): number | null {
  const url = new URL(boardUrl)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80))
}

/**
 * One isolated run's container: privileged, with a private Docker daemon of its own, made when the
 * run first needs it, stopped and kept while the run waits, and removed when the run ends.
 */
export class RunContainer {
  readonly name: string
  private started = false
  private socket: Server | null = null

  constructor(private readonly o: RunContainerOptions) {
    this.name = containerName(o.runId)
  }

  private get marker(): string {
    return join(markers(this.o.home), this.o.runId)
  }

  /** Whether the container was made and setup has not yet succeeded in it. */
  setupOwed(): boolean {
    return existsSync(join(this.o.runDir, SETUP_OWED))
  }

  setupDone(): void {
    rmSync(join(this.o.runDir, SETUP_OWED), { force: true })
  }

  /** With an account's token, that is the Claude credential; else the hosted runner's own. */
  claudeEnv(vars: Record<string, string>, accountToken?: string): Record<string, string> {
    const token = accountToken ?? this.o.hostedClaude?.token ?? ''
    return claudeEnv(this.o.env, this.o.isolation.container_env, vars, token)
  }

  commandEnv(extra: Record<string, string> = {}): Record<string, string> {
    return commandEnv(this.o.env, this.o.isolation.container_env, extra)
  }

  private pathMap(): [string, string][] {
    return [
      [this.o.worktree, IN_CONTAINER.worktree],
      [this.o.runDir, IN_CONTAINER.runDir],
      ...this.o.linked().map((c): [string, string] => [c.path, `${IN_CONTAINER.linked}/${c.key}`]),
    ]
  }

  /** `text` with the runner's paths of this run replaced by the container's. */
  translate(text: string): string {
    return translatePaths(text, this.pathMap())
  }

  /** Why the run cannot be isolated on this machine as it is, checked before anything is made. */
  private async check(): Promise<void> {
    const engine = await this.o.engine.run(['version', '--format', '{{.Server.Os}}'])
    if (engine.code !== 0 || engine.stdout.trim() !== 'linux')
      throw new IsolationError(
        `An isolated run needs Docker with Linux containers on the runner's machine: ${
          engine.code === 0
            ? `the engine runs ${engine.stdout.trim()} containers`
            : engine.stderr.trim()
        }. Start it, then Resume.`,
      )
    if (this.o.hostedClaude !== undefined && !this.o.hostedClaude.token.trim())
      throw new IsolationError(this.o.hostedClaude.blankMessage)
    const missing = this.o.isolation.container_env.filter((name) => !this.o.env[name])
    if (missing.length > 0)
      throw new IsolationError(
        `The project's containers are given ${missing.join(', ')}, which has no value in the runner's environment. Set it and restart the runner, or remove the name from the project's settings, then Resume.`,
      )
  }

  private async command(args: string[], timeoutMs?: number): Promise<string> {
    const result = await this.o.engine.run(args, timeoutMs === undefined ? {} : { timeoutMs })
    if (result.code !== 0)
      throw new IsolationError(
        `The run's container could not be used (docker ${args[0]}):\n${result.stderr.slice(-4_096)}`,
      )
    return result.stdout
  }

  /** The linked projects a container made now would mount; the marker holds the made one's. */
  private linkedKeys(): string {
    return this.o
      .linked()
      .map((c) => c.key)
      .sort()
      .join('\n')
  }

  private mounts(sessions: string): string[] {
    const bind = (source: string, target: string, readonly = false) =>
      `type=bind,src=${source},dst=${target}${readonly ? ',readonly' : ''}`
    const code = [
      'runner/src',
      'runner/bin',
      'runner/package.json',
      'platform/src',
      'platform/package.json',
    ]
    return [
      bind(this.o.worktree, IN_CONTAINER.worktree),
      ...this.o.linked().map((c) => bind(c.path, `${IN_CONTAINER.linked}/${c.key}`, true)),
      bind(this.o.runDir, IN_CONTAINER.runDir),
      bind(sessions, IN_CONTAINER.claude),
      ...code.map((part) => bind(join(BOARD_CHECKOUT, ...part.split('/')), `/board/${part}`, true)),
      [
        `type=volume,src=${this.name},dst=${IN_CONTAINER.docker}`,
        ...Object.entries(this.o.labels ?? {}).map(([k, v]) => `volume-label=${k}=${v}`),
      ].join(','),
    ]
  }

  private async create(image: string, desktop: boolean): Promise<void> {
    const sessions = join(this.o.runDir, 'claude')
    mkdirSync(sessions, { recursive: true })
    const port = loopback(this.o.boardUrl)
    const who = await this.o.identity()
    const env: Record<string, string> = {
      BOARD_GIT_NAME: who.name,
      BOARD_GIT_EMAIL: who.email,
      ...(this.o.user === undefined
        ? {}
        : { BOARD_UID: String(this.o.user.uid), BOARD_GID: String(this.o.user.gid) }),
      ...(port === null
        ? {}
        : {
            BOARD_FORWARD_PORT: String(port),
            BOARD_FORWARD_TARGET: desktop
              ? `host.docker.internal:${port}`
              : `unix:${IN_CONTAINER.runDir}/${SOCKET}`,
          }),
    }
    const labels = {
      'board.run': this.o.runId,
      'board.home': this.o.home,
      ...this.o.labels,
    }
    mkdirSync(markers(this.o.home), { recursive: true })
    writeFileSync(this.marker, this.linkedKeys())
    writeFileSync(join(this.o.runDir, SETUP_OWED), '')
    await this.command([
      'create',
      '--name',
      this.name,
      '--privileged',
      '--init',
      '--user',
      'root',
      ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
      ...this.mounts(sessions).flatMap((mount) => ['--mount', mount]),
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      '--entrypoint',
      'node',
      image,
      RELAY,
    ])
  }

  /** Listens for the container's way to a loopback board, where the engine needs a socket. */
  private async serve(desktop: boolean): Promise<void> {
    const port = loopback(this.o.boardUrl)
    if (desktop || port === null || this.socket !== null) return
    const path = join(this.o.runDir, SOCKET)
    if (Buffer.byteLength(path) > SOCKET_PATH_MAX)
      throw new IsolationError(
        `The board's socket would have too long a path, ${path}: give the runner a shorter BOARD_HOME, then Resume.`,
      )
    const { hostname } = new URL(this.o.boardUrl)
    this.socket = await serveSocket(path, hostname.replace(/^\[|\]$/g, ''), port)
  }

  /**
   * The container running, made or remade as it has to be. One an earlier daemon left running is
   * stopped first, which ends every process left in it.
   */
  async ensure(): Promise<void> {
    if (this.started) return
    await this.check()
    const image = await resolveImage(this.o.engine, this.o.isolation.run_image, this.o.images)
    mkdirSync(this.o.runDir, { recursive: true })
    const found = await this.o.engine.run([
      'inspect',
      '--format',
      '{{.Image}} {{.State.Running}}',
      this.name,
    ])
    let [made = '', running = ''] = found.code === 0 ? found.stdout.trim().split(' ') : []
    // Made from an older image, or with other links mounted (mounts are fixed at its creation):
    // its storage, clone and sessions stay for the new one.
    const linksChanged = () =>
      !existsSync(this.marker) || readFileSync(this.marker, 'utf8') !== this.linkedKeys()
    if (made !== '' && (made !== image || linksChanged())) {
      await this.command(['rm', '-f', this.name])
      made = ''
    }
    const system = await this.o.engine.run(['info', '--format', '{{.OperatingSystem}}'])
    const desktop = system.stdout.includes('Docker Desktop')
    if (made === '') await this.create(image, desktop)
    else if (running === 'true') await this.command(['stop', '-t', STOP_SECONDS, this.name])
    await this.serve(desktop)
    await this.command(['start', this.name])
    await this.ready()
    this.started = true
  }

  /**
   * Waits for the private Docker daemon to answer. It is asked as root: the container starts the
   * daemon only once its user has taken the runner's id, and that fails, ending the container,
   * while a process of the user's runs.
   */
  private async ready(): Promise<void> {
    let last = ''
    for (let i = 0; i < READY_TRIES; i++) {
      const answer = await this.o.engine.run(['exec', '-u', 'root', this.name, 'docker', 'version'])
      if (answer.code === 0) return
      last = answer.stderr
      await new Promise((done) => setTimeout(done, 1_000))
    }
    throw new IsolationError(
      `The Docker daemon inside the run's container did not answer:\n${last.slice(-4_096)}`,
    )
  }

  /**
   * Starts `argv` in the run's clone, as the container's user, with `env` added to the image's
   * own. The caller writes the process's input after what this wrote.
   */
  async spawn(
    argv: string[],
    env: Record<string, string>,
    options: { temporaryHome?: boolean } = {},
  ): Promise<EngineProcess> {
    await this.ensure()
    const child = this.o.engine.spawn([
      'exec',
      '-i',
      '-u',
      'node',
      '-w',
      IN_CONTAINER.worktree,
      this.name,
      'node',
      LAUNCH,
      '--',
      ...argv,
    ])
    // A process that never started makes this write fail; the caller hears of it from the child.
    child.stdin.on('error', () => undefined)
    child.stdin.write(`${JSON.stringify({ env, temporaryHome: options.temporaryHome === true })}\n`)
    return child
  }

  /** Stops the container, and so every process in it; it and its storage are kept. */
  async stop(): Promise<void> {
    this.started = false
    this.socket?.close()
    this.socket = null
    if (!existsSync(this.marker)) return
    const result = await this.o.engine.run(['stop', '-t', STOP_SECONDS, this.name])
    if (result.code !== 0)
      console.error(`board-cli: container ${this.name} was not stopped: ${result.stderr.trim()}`)
  }

  /** Removes the container and its private daemon's storage. A failure is logged only. */
  async remove(): Promise<void> {
    this.started = false
    this.socket?.close()
    this.socket = null
    await removeContainer(this.o.engine, this.o.home, this.o.runId)
  }
}

/** Removes a run's container and volume, when it has a marker under this home. */
export async function removeContainer(
  engine: ContainerEngine,
  home: string,
  runId: string,
): Promise<void> {
  const marker = join(markers(home), runId)
  if (!existsSync(marker)) return
  const name = containerName(runId)
  for (const args of [
    ['rm', '-f', name],
    ['volume', 'rm', name],
  ]) {
    const result = await engine.run(args)
    if (result.code !== 0 && !/no such/i.test(result.stderr)) {
      console.error(`board-cli: ${name} was not removed: ${result.stderr.trim()}`)
      return
    }
  }
  rmSync(marker, { force: true })
}

/** Stops the containers of this home's runs that the daemon does not carry. */
export async function sweepContainers(
  engine: ContainerEngine,
  home: string,
  keep: ReadonlySet<string>,
): Promise<void> {
  if (!existsSync(markers(home))) return
  for (const runId of readdirSync(markers(home))) {
    if (!keep.has(runId)) await engine.run(['stop', '-t', STOP_SECONDS, containerName(runId)])
  }
}
