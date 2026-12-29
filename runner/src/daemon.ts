import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { BoardApi, isRefusedKey } from './api.js'
import { claimHome } from './board-home.js'
import { IsolatedGit, type Mirrored } from './clone.js'
import { dockerEngine, type ContainerEngine } from './container/engine.js'
import {
  hostIdentity,
  removeContainer,
  RunContainer,
  sweepContainers,
} from './container/run-container.js'
import {
  ConfigurationError,
  loadRunnerConfig,
  type RunnerConfig,
  type WorkConfig,
} from './config.js'
import { SettingsReader } from './settings.js'
import { SIGN_IN_COMMAND, signInOf, type SignIn } from './claude-env.js'
import { StartFailure } from './phases/process.js'
import type { RunKind, Work } from './contract.js'
import { carryOut, cleanUp, type Outcome, type Phases } from './delivery.js'
import { draftSpec } from './drafting.js'
import { realExec } from './exec.js'
import { checkClaudeVersion } from './claude-version.js'
import {
  findExecutable,
  projectShell,
  resolveExecutable,
  STOP_REQUEST,
  type Where,
} from '@board/platform'
import { runnerCode } from './fingerprint.js'
import {
  carryHelp,
  carryIdeas,
  carryMockup,
  clearEndedHelps,
  HELP_SLOTS,
  helpLeftovers,
} from './help.js'
import { rephraseDescription } from './rephrase.js'
import { suggestTitle } from './titling.js'
import { Git } from './git.js'
import {
  helpWithOwnClones,
  ideasWithOwnClones,
  mockupWithOwnClones,
  withOwnClones,
} from './own-clone.js'
import type { CredentialLookup } from './git-token.js'
import { realKeepAwake, type KeepAwake } from './keep-awake.js'
import { readLinked } from './linked.js'
import { runPaths, TakenAwaySink } from './run-steps.js'
import { resolveRunnerId } from './runner-id.js'
import { continuePhase, endPhase, restartPhase, rolloverPhase, startPhase } from './phases/phase.js'
import { dropSpooledRunEnds } from './sink.js'
import { checkTestCommand, type CheckTestCommand } from './command-check.js'
import { runTestCommand } from './test-command.js'

const BACKOFF_MS = 5_000
/** The exit status that tells the wrapper to start the daemon again. */
export const RESTART_STATUS = 75
const SETTLE_MS = 2_000
const REFUSED_LINE =
  "board-cli: the board refused this runner's key; add a runner on the board's Runners page and set RUNNER_KEY"
/** A claim older than this is the sweeper's: the run is blocked as `runner_lost`. */
const HANDOFF_FRESH_MS = 60_000

/** The main loop claims these; the title loop claims `title` and `rephrase`, nothing else. */
const MAIN_KINDS: readonly RunKind[] = ['spec', 'delivery']
const TITLE_KINDS: readonly RunKind[] = ['title', 'rephrase']

/** The work a handoff can carry: a start or a resume of a spec or delivery run. */
type Handable = Extract<Work, { kind: 'start' | 'resume' }>

/** What one claim of the main loop came to. */
type Carried = Outcome | 'drafted' | 'suggested' | 'cleaned' | 'handed'

const PHASES: Phases = {
  start: startPhase,
  resume: continuePhase,
  restart: restartPhase,
  rollover: rolloverPhase,
  end: endPhase,
}

/** What the daemon says, once, when a local board answers and `BOARD_CLAUDE_TOKEN` is still set. */
export const IGNORED_TOKEN_LINE =
  "BOARD_CLAUDE_TOKEN is ignored; its setting is now on the board's Settings page (Claude accounts) and each project's Settings page (How Claude signs in)"

/** The reason a start failure of a help, an ideas run or a mockup run gives, else its fixed text. */
export function sideFailureReason(error: unknown, fixed: string): string {
  return error instanceof StartFailure && error.command === SIGN_IN_COMMAND ? error.output : fixed
}

export class Daemon {
  private readonly api: BoardApi
  /** The board's settings, read before each piece of work. */
  private readonly settings: SettingsReader
  /** How each Claude Code process signs in, settled by the board before each one. */
  private readonly signIn: SignIn
  /** Whether `BOARD_CLAUDE_TOKEN` was set when the daemon started, and whether it has been said ignored. */
  private readonly claudeTokenSet: boolean
  private ignoredSaid = false
  private readonly git: Git
  private readonly engine: ContainerEngine
  private readonly fingerprint: () => string
  private readonly startCode: string
  private readonly handoffPath: string
  /** Set once the daemon has asked to exit: nothing more is claimed. */
  private exiting = false
  /** Set once either loop has seen the code move: neither sends a new claim request. */
  private moved = false
  /** Set once the refused key was logged, until a claim is accepted again. */
  private refusedSaid = false
  /** Aborted when the daemon exits: a title run in flight ends failed, "the runner stopped". */
  private readonly titleStop = new AbortController()
  private codeCheck: Promise<boolean> | null = null
  /**
   * The spec and delivery claims taken after the code moved, which no lane carries out: they are
   * heartbeated until the daemon exits, then left in the handoff file for the next daemon.
   */
  private readonly handed: { work: Handable; claimedAt: Date; heard: Date }[] = []
  private handedTimer: NodeJS.Timeout | undefined
  /** Each run in hand: the last carry queued for it. */
  private readonly inHand = new Map<string, Promise<unknown>>()
  /** The title loop, running, so an exit can wait for it. */
  private titleLane: Promise<void> = Promise.resolve()
  /** Aborted when the daemon restarts on moved code: a help in flight ends failed at once. */
  private readonly helpStop = new AbortController()
  /** The help loop, running, so an exit can wait for it. */
  private helpLane: Promise<void> = Promise.resolve()

  constructor(
    private readonly config: RunnerConfig,
    private readonly overrides: Partial<{
      api: BoardApi
      git: Git
      /** The container engine of isolated runs; the `docker` command unless given. */
      engine: ContainerEngine
      /** git's credential for github.com: real git unless a test injects a lookup. */
      credential: CredentialLookup
      /** git's account under a repository's owner, for push and fetch. */
      account: CredentialLookup
      /** Where `BOARD_GITHUB_TOKEN` is read: the daemon's own environment unless given. */
      env: NodeJS.ProcessEnv
      /** The Claude token a run's container is given, when it is not in `env`. */
      claudeToken: string
      phases: Phases
      runTests: typeof runTestCommand
      checkCommand: CheckTestCommand
      /** The idle-sleep hold taken while a spec or delivery run is carried. */
      keepAwake: KeepAwake
      clock: () => Date
      fingerprint: () => string
      exit: (status: number) => void
      /** The wait between the two reads of the moved-code check. */
      settle: () => Promise<void>
      handoffPath: string
      /** The wait before a failed claim is made again. */
      backoffMs: number
    }> = {},
  ) {
    this.engine = overrides.engine ?? dockerEngine()
    this.fingerprint = overrides.fingerprint ?? runnerCode
    this.startCode = this.fingerprint()
    this.handoffPath = overrides.handoffPath ?? join(config.home, 'handoff.json')
    this.api = overrides.api ?? new BoardApi(config.boardUrl, config.runnerKey)
    this.settings = new SettingsReader(this.api)
    this.claudeTokenSet =
      (overrides.claudeToken ?? (overrides.env ?? process.env).BOARD_CLAUDE_TOKEN ?? '').trim() !==
      ''
    this.signIn = signInOf({
      claudeAccounts: async () => {
        // No default: with no answer ever read the settings are read again before the process.
        if (this.settings.claudeAccounts === undefined) await this.settings.read()
        this.sayIgnored()
        return this.settings.claudeAccounts
      },
      claudeSignIn: (project) => this.api.claudeSignIn(project),
    })
    this.git =
      overrides.git ??
      new Git(realExec, config.ghBin, undefined, undefined, {
        ...(overrides.env === undefined ? {} : { env: overrides.env }),
        ...(overrides.credential === undefined ? {} : { credential: overrides.credential }),
        ...(overrides.account === undefined ? {} : { account: overrides.account }),
        ...(config.githubApiUrl === undefined ? {} : { apiUrl: config.githubApiUrl }),
      })
  }

  /**
   * Claims one piece of work and carries it out. `false` when there was nothing to claim. A run
   * that pauses or blocks is released: the daemon goes back to claiming, and the run comes back
   * as a resume (slice 2 spec, §6).
   */
  async runOnce(shutdown?: AbortSignal): Promise<Carried | false> {
    const taken = await this.take(shutdown)
    return taken === null ? false : taken.done
  }

  private get backoffMs(): number {
    return this.overrides.backoffMs ?? BACKOFF_MS
  }

  private backOff(): Promise<void> {
    return new Promise((done) => setTimeout(done, this.backoffMs))
  }

  /** The answer of a claim the board accepted: a later refusal of the key is news again. */
  private async accepted<T>(claim: Promise<T>): Promise<T> {
    const work = await claim
    this.refusedSaid = false
    return work
  }

  /** A claim loop's failed turn: logged, a refused key once for all the loops, then a wait. */
  private async failedTurn(error: unknown): Promise<void> {
    if (!isRefusedKey(error))
      console.error(
        `board-cli: ${error instanceof Error ? error.message : String(error)}; retrying in ${this.backoffMs / 1000}s`,
      )
    else if (!this.refusedSaid) {
      this.refusedSaid = true
      console.error(REFUSED_LINE)
    }
    await this.backOff()
  }

  /** The start's configuration with the board's settings read now, for one piece of work. */
  private async workConfig(): Promise<WorkConfig> {
    const settings = await this.settings.read()
    this.sayIgnored()
    return { ...this.config, ...settings }
  }

  /** Says once that `BOARD_CLAUDE_TOKEN` is ignored: the board has Claude accounts and it was set. */
  private sayIgnored(): void {
    if (this.ignoredSaid || !this.claudeTokenSet || this.settings.claudeAccounts !== true) return
    this.ignoredSaid = true
    console.log(IGNORED_TOKEN_LINE)
  }

  private async claim(kinds: readonly RunKind[]): Promise<Work | null> {
    const work = await this.accepted(
      this.api.claim(this.config.runnerId, this.config.claimWaitMs, kinds),
    )
    return work === null ? null : withOwnClones(work, this.config.home)
  }

  /** Claims one piece of work and starts it, without waiting for it: null when there was none. */
  private async take(shutdown?: AbortSignal): Promise<{ done: Promise<Carried> } | null> {
    const work = await this.claim(MAIN_KINDS)
    if (work === null) return null
    const runId = work.run.id
    if (work.kind === 'cleanup')
      return {
        done: this.inTurn(runId, async () => {
          await this.cleanUp(work)
          return 'cleaned' as const
        }),
      }
    const claimedAt = this.now()
    if (this.moved || (await this.sawMovedCode())) {
      this.listHanded(work, claimedAt)
      return { done: Promise.resolve('handed') }
    }
    const waits = this.inHand.has(runId)
    return {
      done: this.inTurn(runId, async () => {
        // The code may have moved while this claim waited for the earlier carry.
        if (waits && (await this.sawMovedCode())) {
          this.listHanded(work, this.now())
          return 'handed'
        }
        return this.carryWork(work, shutdown)
      }),
    }
  }

  /**
   * Carries out `carry` once every earlier carry of the run has ended: a run is never carried
   * twice at once. The earlier carry heartbeats the run while this one waits.
   */
  private inTurn<T>(runId: string, carry: () => Promise<T>): Promise<T> {
    const earlier = this.inHand.get(runId)
    const turn = earlier === undefined ? carry() : earlier.then(carry, carry)
    this.inHand.set(runId, turn)
    const forget = () => {
      if (this.inHand.get(runId) === turn) this.inHand.delete(runId)
    }
    void turn.then(forget, forget)
    return turn
  }

  /**
   * The title lane's turn: claims a title run, or the cleanup of one, and carries it out beside
   * whatever the main loop is doing. A title claim is never handed on: once the code has moved,
   * or the daemon is exiting, it ends failed, "the runner stopped".
   */
  async runTitleOnce(
    shutdown?: AbortSignal,
  ): Promise<'suggested' | 'failed' | 'cancelled' | 'released' | 'cleaned' | false> {
    const work = await this.claim(TITLE_KINDS)
    if (work === null) return false
    if (work.kind === 'cleanup') {
      await this.cleanUp(work)
      return 'cleaned'
    }
    if (work.kind !== 'start') throw new Error('a title run is never resumed')
    const stopping = new AbortController()
    if (this.moved || (await this.sawMovedCode())) stopping.abort()
    const signals = [this.titleStop.signal, stopping.signal, ...(shutdown ? [shutdown] : [])]
    const outcome = await this.carryWork(work, AbortSignal.any(signals))
    return outcome as 'suggested' | 'failed' | 'cancelled' | 'released'
  }

  /** Never handed on: a cleanup runs no hook, so the old code carries it out. */
  private async cleanUp(work: Extract<Work, { kind: 'cleanup' }>): Promise<void> {
    const { id, repo_path, isolated, project_key } = work.run
    // The container holds the clone's mount: it goes first.
    if (isolated === true) await removeContainer(this.engine, this.config.home, id)
    await cleanUp(work, {
      git:
        isolated === true && project_key !== undefined
          ? this.isolatedGit(id, { key: project_key, repo_path }, [])
          : this.git,
      config: this.config,
      ...(this.overrides.clock === undefined ? {} : { clock: this.overrides.clock }),
    })
  }

  /**
   * An isolated run's git: a clone from the board's mirror where a plain run has a worktree. The
   * linked projects are the claim's and those of the checkouts already made.
   */
  private isolatedGit(runId: string, project: Mirrored, links: readonly Mirrored[]): Git {
    const paths = runPaths(this.config.home, runId)
    return new IsolatedGit(this.git, {
      home: this.config.home,
      worktree: paths.worktree,
      project,
      links: [...links, ...readLinked(paths.runDir)],
    })
  }

  /** What an isolated run's container reads of the runner's environment: the token and `names`. */
  private containerSource(names: readonly string[]): NodeJS.ProcessEnv {
    const env = this.overrides.env ?? process.env
    return Object.fromEntries(names.map((name) => [name, env[name]]))
  }

  /**
   * A registered runner on a hosted board spends its own Claude token in its containers, read here
   * and nowhere else, never sent to the board. On a local board each Claude process is given its
   * account's token instead and this is ignored.
   */
  private hostedClaude(): { token: string; blankMessage: string } | undefined {
    if (this.settings.claudeAccounts !== false) return undefined
    const env = this.overrides.env ?? process.env
    return {
      token: this.overrides.claudeToken ?? env.BOARD_CLAUDE_TOKEN ?? '',
      blankMessage:
        "BOARD_CLAUDE_TOKEN is not set in the runner's environment: make one with `claude setup-token`, set it, restart the runner, then Resume.",
    }
  }

  /** An isolated run's container, made when the run first needs it. */
  private container(work: Extract<Work, { kind: 'start' | 'resume' }>): RunContainer | undefined {
    const { run } = work
    if (!run.isolation) return undefined
    const paths = runPaths(this.config.home, run.id)
    const { getuid, getgid } = process
    return new RunContainer({
      engine: this.engine,
      home: this.config.home,
      runId: run.id,
      worktree: paths.worktree,
      runDir: paths.runDir,
      linked: () => readLinked(paths.runDir),
      isolation: run.isolation,
      boardUrl: this.config.boardUrl,
      env: this.containerSource(run.isolation.container_env),
      ...(this.hostedClaude() === undefined ? {} : { hostedClaude: this.hostedClaude()! }),
      identity: () =>
        hostIdentity([run.project.repo_path, join(this.config.home, 'repos', run.project.key)]),
      // On Linux what the container writes into its mounts is the runner's own user's.
      ...(process.platform === 'linux' && getuid !== undefined && getgid !== undefined
        ? { user: { uid: getuid(), gid: getgid() } }
        : {}),
    })
  }

  /** `movedCode`, remembered: the first loop to see it stops both from claiming. */
  private async sawMovedCode(): Promise<boolean> {
    if (this.moved) return true
    // Both loops ask at once: they share the one check, and so its one settle wait.
    this.codeCheck ??= this.movedCode().finally(() => {
      this.codeCheck = null
    })
    if (await this.codeCheck) this.moved = true
    return this.moved
  }

  /**
   * Whether the runner's code has moved since this daemon started. One read equal to the start
   * fingerprint ends the check; a read that differs is read again after a wait, and counts only
   * if the second read agrees (a pull or an edit still in progress does not). A read that fails,
   * as one does when a pull removes a file mid-read, differs and never agrees.
   */
  async movedCode(): Promise<boolean> {
    const first = this.readCode()
    if (first === this.startCode) return false
    await (
      this.overrides.settle ?? (() => new Promise<void>((done) => setTimeout(done, SETTLE_MS)))
    )()
    const second = this.readCode()
    return first !== null && second === first
  }

  private readCode(): string | null {
    try {
      return this.fingerprint()
    } catch {
      return null
    }
  }

  private exit(status: number): void {
    this.exiting = true
    ;(this.overrides.exit ?? ((code: number) => process.exit(code)))(status)
  }

  private now(): Date {
    return (this.overrides.clock ?? (() => new Date()))()
  }

  /**
   * Lists a claim taken after the code moved. The board is told the run is alive, every
   * heartbeat interval, until the daemon exits, so the sweeper does not lose it.
   */
  private listHanded(work: Handable, claimedAt: Date): void {
    this.handed.push({ work, claimedAt, heard: claimedAt })
    this.handedTimer ??= setInterval(() => void this.beatHanded(), this.config.heartbeatMs)
  }

  /** One heartbeat for every listed claim; `heard` moves to when the board last got one. */
  private async beatHanded(): Promise<void> {
    if (this.handed.length === 0) return
    const sent = this.now()
    await this.api
      .heartbeat(
        this.config.runnerId,
        this.handed.map((claim) => claim.work.run.id),
      )
      .then(
        () => {
          for (const claim of this.handed) if (sent > claim.heard) claim.heard = sent
        },
        (error: unknown) => {
          // The board has ended these runs: nothing is left to hand on.
          if (isRefusedKey(error)) this.handed.length = 0
        },
      )
  }

  /**
   * The code moved and every run in hand has ended: the title and help lanes are stopped, the listed
   * claims are heartbeated once more and left in the handoff file, each with the time the board
   * last heard of its run, and the daemon exits once.
   */
  private async restartOnMovedCode(): Promise<void> {
    console.log(
      this.handed.length > 0
        ? "board-cli: the runner's code changed; handed the claims on and restarting"
        : "board-cli: the runner's code changed; restarting",
    )
    await this.quiesceLanes()
    clearInterval(this.handedTimer)
    await this.beatHanded()
    if (this.handed.length > 0) {
      const temporary = `${this.handoffPath}.tmp`
      writeFileSync(
        temporary,
        JSON.stringify(
          this.handed.map(({ work, heard }) => ({ work, claimed_at: heard.toISOString() })),
        ),
      )
      renameSync(temporary, this.handoffPath)
    }
    this.exit(RESTART_STATUS)
  }

  /**
   * At start: reads the claims the previous daemon handed on, a list or the older single object.
   * The file goes first, so a crash cannot carry the same work out twice. A claim that is not a
   * start or resume, or is 60 s old or older, is discarded with a log line; the sweeper blocks
   * that run.
   */
  private readHandoff(): Handable[] {
    if (!existsSync(this.handoffPath)) return []
    const discard = (why: string) => console.log(`board-cli: handoff discarded: ${why}`)
    let text: string
    try {
      text = readFileSync(this.handoffPath, 'utf8')
    } catch (error) {
      rmSync(this.handoffPath, { force: true, recursive: true })
      discard(`the file could not be read (${error instanceof Error ? error.message : error})`)
      return []
    }
    rmSync(this.handoffPath, { force: true, recursive: true })
    let entries: { work: Work; claimed_at: string }[]
    try {
      const parsed: unknown = JSON.parse(text)
      entries = (Array.isArray(parsed) ? parsed : [parsed]) as typeof entries
      for (const entry of entries) {
        const claimedAt = Date.parse(entry.claimed_at)
        if (typeof entry.work !== 'object' || entry.work === null || Number.isNaN(claimedAt))
          throw new Error('unexpected shape')
      }
    } catch {
      discard('the file could not be parsed')
      return []
    }
    const fresh: Handable[] = []
    for (const { work, claimed_at } of entries) {
      if (work.kind !== 'start' && work.kind !== 'resume') {
        discard(`it holds a ${String((work as { kind: unknown }).kind)}, which is never handed on`)
        continue
      }
      if (this.now().getTime() - Date.parse(claimed_at) >= HANDOFF_FRESH_MS) {
        discard('the claim is 60 s old or older; the sweeper blocks the run')
        continue
      }
      fresh.push(work)
    }
    return fresh
  }

  /** Carries out a claim the previous daemon handed on, if the board still wants it. */
  private async carryTakenOver(work: Handable, shutdown?: AbortSignal): Promise<void> {
    try {
      const { cancel } = await this.api.heartbeat(this.config.runnerId, [work.run.id])
      if (cancel.includes(work.run.id)) {
        console.log('board-cli: handoff discarded: the board no longer wants the run')
        return
      }
      await this.carryWork(work, shutdown)
    } catch (error) {
      if (isRefusedKey(error)) {
        console.log('board-cli: handoff discarded: the board refused the key')
        return
      }
      console.error(
        `board-cli: handed-on work failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private async carryWork(
    work: Extract<Work, { kind: 'start' | 'resume' }>,
    shutdown?: AbortSignal,
  ): Promise<Outcome | 'drafted' | 'suggested'> {
    const runId = work.run.id
    // A resume claim supersedes any end the earlier claim could only spool while the board was down.
    if (work.kind === 'resume')
      dropSpooledRunEnds(join(this.config.home, 'runs', runId, 'events.ndjson'))
    const controller = new AbortController()
    let pauseAsked = false
    const refused = new AbortController()
    const beat = () =>
      this.api
        .heartbeat(this.config.runnerId, [runId])
        .then(({ cancel, pause }) => {
          if (cancel.includes(runId)) controller.abort()
          if (pause.includes(runId)) pauseAsked = true
        })
        .catch((error: unknown) => {
          if (isRefusedKey(error)) refused.abort()
        })
    const heartbeat = setInterval(() => void beat(), this.config.heartbeatMs)
    const keyRefused = async () => {
      if (!refused.signal.aborted) await beat()
      return refused.signal.aborted
    }
    // A run the board cancelled or no longer lets this runner near: its token is refused.
    const gone = async () => (await keyRefused()) || controller.signal.aborted
    const git = work.run.isolation
      ? this.isolatedGit(runId, work.run.project, work.run.links ?? [])
      : this.git
    // Read before the container is made: whether the board has accounts says whose token it gets.
    const workConfig = await this.workConfig()
    const box = this.container(work)
    let token = ''
    // Only the main lane's runs hold the Mac awake; title and rephrase runs do not.
    const release =
      work.run.kind === 'spec' || work.run.kind === 'delivery'
        ? (this.overrides.keepAwake ?? realKeepAwake()).take()
        : () => {}
    try {
      const deps = {
        api: this.api,
        git,
        ...(box === undefined ? {} : { box }),
        sink: new TakenAwaySink(
          this.api,
          join(this.config.home, 'runs', runId, 'events.ndjson'),
          () => token,
          gone,
        ),
        setToken: (next: string) => {
          token = next
        },
        phases: this.overrides.phases ?? PHASES,
        runTests:
          this.overrides.runTests ??
          ((command, cwd, options) => {
            const shell = this.config.projectShell
            return runTestCommand(command, cwd, { ...options, ...(shell ? { shell } : {}) })
          }),
        checkCommand:
          this.overrides.checkCommand ??
          ((command, worktree, env, _shell, contained) =>
            checkTestCommand(command, worktree, env, this.config.projectShell ?? 'sh', contained)),
        config: workConfig,
        signIn: this.signIn,
        runnerCode: this.startCode,
        currentCode: this.fingerprint,
        signal: controller.signal,
        // A refused key stops the processes and the project's commands, as a stop does.
        shutdown: AbortSignal.any([refused.signal, ...(shutdown === undefined ? [] : [shutdown])]),
        refused: refused.signal,
        keyRefused,
        pauseRequested: () => pauseAsked,
        ...(this.overrides.clock === undefined ? {} : { clock: this.overrides.clock }),
      }
      // A draft or a delivery: the same machinery, different stages (slice 3 spec, §5).
      if (work.run.kind === 'title') {
        if (work.kind !== 'start') throw new Error('a title run is never resumed')
        return await suggestTitle(work, deps)
      }
      if (work.run.kind === 'rephrase') {
        if (work.kind !== 'start') throw new Error('a rephrase run is never resumed')
        return await rephraseDescription(work, deps)
      }
      return work.run.kind === 'spec'
        ? await draftSpec(work, deps)
        : await carryOut(work, {
            ...deps,
            runTests: deps.runTests,
            checkCommand: deps.checkCommand,
          })
    } finally {
      // A paused or blocked run keeps its container, stopped; a removed one is left alone.
      await box?.stop()
      // Whatever the carry came to, an isolated run's commits are in its mirror now.
      if (work.run.isolation)
        await git
          .keepBranch()
          .catch((error: unknown) =>
            console.error(
              `board-cli: run ${runId}: its branch was not kept: ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
      clearInterval(heartbeat)
      release()
    }
  }

  /**
   * Until `stop`: the main loop, a title lane and a help lane. The main loop claims spec and
   * delivery runs and carries every one it is given at once; a stop mid-run blocks that run,
   * which Resume continues (spec §8). The title lane claims title runs beside it; a stop mid-run
   * fails a title run. The help lane carries helps, never more than `HELP_SLOTS` at once, shared
   * by every run. The claims the previous daemon handed on are carried out beside the loop's own.
   */
  async loop(stop: AbortSignal): Promise<void> {
    const taken = this.readHandoff()
    // A daemon that died left these running: only the runs taken over are carried on.
    await sweepContainers(this.engine, this.config.home, new Set(taken.map((work) => work.run.id)))
    this.titleLane = this.titleLoop(stop)
    this.helpLane = this.helpLoop(stop)
    await this.mainLoop(stop, taken)
    if (this.moved && !this.exiting) await this.restartOnMovedCode()
    await Promise.all([this.titleLane, this.helpLane])
  }

  /**
   * Claims until a stop or until the code moved, then waits for every run in hand; the daemon
   * then exits once. No claim waits for another run's carry to end.
   */
  private async mainLoop(stop: AbortSignal, taken: Handable[]): Promise<void> {
    const running = new Set<Promise<void>>()
    const report = (error: unknown) =>
      console.error(`board-cli: ${error instanceof Error ? error.message : String(error)}`)
    const hold = (carry: Promise<unknown>) => {
      const held: Promise<void> = carry
        .then(() => undefined, report)
        .finally(() => running.delete(held))
      running.add(held)
    }
    for (const work of taken) hold(this.inTurn(work.run.id, () => this.carryTakenOver(work, stop)))
    while (!stop.aborted && !this.exiting) {
      if (await this.sawMovedCode()) {
        // Title and help runs in hand end now; the daemon exits once the runs in hand are done.
        this.titleStop.abort()
        this.helpStop.abort()
        break
      }
      try {
        const claimed = await this.take(stop)
        if (claimed !== null) hold(claimed.done)
      } catch (error) {
        await this.failedTurn(error)
      }
    }
    await Promise.all(running)
  }

  /**
   * Before the daemon exits with the main loop idle or its claim handed on: a title run in
   * flight is stopped, and so ends failed, "the runner stopped"; an open title claim is waited
   * for, at most the claim wait.
   */
  private async quiesceTitleLane(): Promise<void> {
    this.titleStop.abort()
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      this.titleLane,
      new Promise<void>((done) => {
        timer = setTimeout(done, this.config.claimWaitMs + this.config.stopGraceMs)
      }),
    ])
    clearTimeout(timer)
  }

  /**
   * Before the daemon exits on moved code: both lanes are stopped. A running help ends at once,
   * failed "runner restarted" (once the code moved the guard refuses even its saving call, so it
   * could never finish), and a claim still open is waited for, at most the claim wait.
   */
  private async quiesceLanes(): Promise<void> {
    this.helpStop.abort()
    await Promise.all([this.quiesceTitleLane(), this.quiesceHelpLane()])
  }

  private async quiesceHelpLane(): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      this.helpLane,
      new Promise<void>((done) => {
        timer = setTimeout(done, this.config.claimWaitMs + this.config.stopGraceMs + 5_000)
      }),
    ])
    clearTimeout(timer)
  }

  /**
   * Carries helps, ideas runs and mockup runs, never more than `HELP_SLOTS` of them at once: each kind has a
   * claim loop of its own, sharing the slots. Neither is handed on through the handoff file: one
   * claimed once the code has moved is given back to the board, queued again, and the new daemon
   * claims it as usual.
   */
  async helpLoop(stop: AbortSignal): Promise<void> {
    // What a killed daemon left behind is cleared before the first claim.
    if (helpLeftovers(this.config.home).length > 0)
      await clearEndedHelps(this.api, this.git, this.config.home).catch(() => undefined)
    const running = new Set<Promise<void>>()
    const deps = {
      api: this.api,
      git: this.git,
      config: this.config,
      runnerCode: this.startCode,
      shutdown: stop,
      restart: this.helpStop.signal,
      signIn: this.signIn,
    }
    await Promise.all([
      this.sideClaims(stop, running, {
        claim: async () => {
          const help = await this.accepted(
            this.api.claimHelp(this.config.runnerId, this.config.claimWaitMs),
          )
          return help === null ? null : helpWithOwnClones(help, this.config.home)
        },
        release: (work) => this.api.releaseHelp(work.id, this.config.runnerId),
        carry: async (work) =>
          carryHelp(work, { ...deps, config: await this.workConfig() }).catch((error: unknown) => {
            console.error(
              `board-cli: help ${work.id}: ${error instanceof Error ? error.message : String(error)}`,
            )
            return this.api
              .failHelp(work.id, sideFailureReason(error, 'the helper could not run'))
              .catch(() => undefined)
          }),
      }),
      this.sideClaims(stop, running, {
        claim: async () => {
          const ideas = await this.accepted(
            this.api.claimIdeas(this.config.runnerId, this.config.claimWaitMs),
          )
          return ideas === null ? null : ideasWithOwnClones(ideas, this.config.home)
        },
        release: (work) => this.api.releaseIdeas(work.run.id, this.config.runnerId),
        carry: async (work) =>
          carryIdeas(work, { ...deps, config: await this.workConfig() }).catch((error: unknown) => {
            console.error(
              `board-cli: ideas run ${work.run.id}: ${error instanceof Error ? error.message : String(error)}`,
            )
            return this.api
              .failIdeas(work.run.id, sideFailureReason(error, 'the ideas session could not run'))
              .catch(() => undefined)
          }),
      }),
      this.sideClaims(stop, running, {
        claim: async () => {
          const mockup = await this.accepted(
            this.api.claimMockups(this.config.runnerId, this.config.claimWaitMs),
          )
          return mockup === null ? null : mockupWithOwnClones(mockup, this.config.home)
        },
        release: (work) => this.api.releaseMockup(work.run.id, this.config.runnerId),
        carry: async (work) =>
          carryMockup(work, { ...deps, config: await this.workConfig() }).catch(
            (error: unknown) => {
              console.error(
                `board-cli: mockup run ${work.run.id}: ${error instanceof Error ? error.message : String(error)}`,
              )
              return this.api
                .failMockup(
                  work.run.id,
                  sideFailureReason(error, 'the mockup session could not run'),
                )
                .catch(() => undefined)
            },
          ),
      }),
    ])
    // The code moved: a help in hand cannot finish, so it ends now rather than at the exit.
    if (this.moved) this.helpStop.abort()
    await Promise.all(running)
  }

  /** One claim loop of the help lane: it takes work only while the lane has a free slot. */
  private async sideClaims<W>(
    stop: AbortSignal,
    running: Set<Promise<void>>,
    kind: {
      claim: () => Promise<W | null>
      release: (work: W) => Promise<void>
      carry: (work: W) => Promise<void>
    },
  ): Promise<void> {
    const idle = () => stop.aborted || this.exiting || this.moved || this.helpStop.signal.aborted
    while (!idle()) {
      if (running.size >= HELP_SLOTS) {
        await Promise.race(running)
        continue
      }
      try {
        if (await this.sawMovedCode()) break
        const work = await kind.claim()
        if (work === null) continue
        if (idle() || (await this.sawMovedCode())) {
          await kind.release(work).catch(() => undefined)
          break
        }
        // The other loop may have taken the last slot while this claim waited.
        if (running.size >= HELP_SLOTS) {
          await kind.release(work).catch(() => undefined)
          continue
        }
        const carried: Promise<void> = kind.carry(work).finally(() => running.delete(carried))
        running.add(carried)
      } catch (error) {
        await this.failedTurn(error)
      }
    }
  }

  private async titleLoop(stop: AbortSignal): Promise<void> {
    while (!stop.aborted && !this.exiting && !this.moved && !this.titleStop.signal.aborted) {
      if (await this.sawMovedCode()) return
      try {
        await this.runTitleOnce(stop)
      } catch (error) {
        await this.failedTurn(error)
      }
    }
  }
}

/**
 * The runner's GitHub CLI (AIDP-298). A `GH_BIN` the owner set must name one, as before. Unset, a
 * `gh` on PATH is taken; with none, the runner starts without it and says so in `line`. A `gh`
 * found that cannot be started is refused either way.
 */
export function ghForRunner(
  ghBin: string | null,
  where: Where,
): { bin: string | null; line: string | null } {
  if (ghBin !== null) return { bin: resolveExecutable('GH_BIN', ghBin, where), line: null }
  const bin = findExecutable('GH_BIN', 'gh', where)
  return {
    bin,
    line:
      bin === null
        ? "board-cli: gh not found on the runner's PATH: pull requests need a github.com git credential or BOARD_GITHUB_TOKEN"
        : null,
  }
}

export async function main(): Promise<void> {
  let config: RunnerConfig
  let ghLine: string | null
  let untestedLine: string | undefined
  // Taken out of this process's environment before anything is started, so that no process on
  // this machine inherits it: only a run's container is given it.
  const claudeToken = process.env.BOARD_CLAUDE_TOKEN
  delete process.env.BOARD_CLAUDE_TOKEN
  try {
    const loaded = loadRunnerConfig(process.env)
    const where = { platform: process.platform, env: process.env }
    // Every later start uses the path the check found, never the bare name again.
    const claudeBin = resolveExecutable('CLAUDE_BIN', loaded.claudeBin, where)
    const gh = ghForRunner(loaded.ghBin, where)
    ghLine = gh.line
    config = {
      ...loaded,
      claudeBin,
      ghBin: gh.bin,
      projectShell: projectShell(where),
    }
    untestedLine = await checkClaudeVersion(config.claudeBin)
    // Last of the checks, and before the daemon writes anything of its own into the home.
    claimHome(config.home, config.boardUrl)
    // Only now is the home this board's to write in; no claim has been sent yet.
    config = {
      ...config,
      runnerId: resolveRunnerId(process.env.RUNNER_ID, config.home, hostname()),
    }
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    console.error(`board-cli: ${error.message}`)
    process.exit(1)
  }
  if (ghLine !== null) console.log(ghLine)
  if (untestedLine !== undefined) console.log(`board-cli: ${untestedLine}`)
  const stop = new AbortController()
  const unwatch = watchStop({ platform: process.platform, home: config.home, controller: stop })
  console.log(`board-cli: runner ${config.runnerId} claiming from ${config.boardUrl}`)
  await new Daemon(config, claudeToken === undefined ? {} : { claudeToken }).loop(stop.signal)
  unwatch()
}

/** The signals that stop the daemon: a console's Ctrl-Break too on Windows. */
export function stopSignals(platform: NodeJS.Platform): NodeJS.Signals[] {
  return platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
}

/**
 * Everything that stops the daemon: its stop signals, and the stop request file in its home,
 * which a program outside the console writes (AIDP-265). The file is the wrapper's to remove.
 * Returns what undoes the watch.
 */
export function watchStop(o: {
  platform: NodeJS.Platform
  home: string
  controller: AbortController
  pollMs?: number
}): () => void {
  const onSignal = () => o.controller.abort()
  const signals = stopSignals(o.platform)
  for (const signal of signals) process.on(signal, onSignal)
  const request = join(o.home, STOP_REQUEST)
  const poll = setInterval(() => {
    if (existsSync(request)) o.controller.abort()
  }, o.pollMs ?? 500)
  poll.unref()
  return () => {
    clearInterval(poll)
    for (const signal of signals) process.off(signal, onSignal)
  }
}
