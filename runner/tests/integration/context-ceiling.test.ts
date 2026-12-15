import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BoardApi } from '../../src/api.js'
import type { RunnerConfig } from '../../src/config.js'
import type { Checkpoint, RunnerEvent, RunWork, Work } from '../../src/contract.js'
import { realExec, type Exec } from '../../src/exec.js'
import { Git } from '../../src/git.js'
import {
  continuePhase,
  endPhase,
  restartPhase,
  rolloverPhase,
  startPhase,
} from '../../src/phases/phase.js'
import { prepareRunDir, readRollover, writeExcluded } from '../../src/phases/run-dir.js'
import { runSteps, type Phases, type RunDeps } from '../../src/run-steps.js'
import { EventSink } from '../../src/sink.js'
import { targetRepository, useTestGitIdentity } from './target-repo.js'

const RUN_ID = '00000000-0000-4000-8000-000000000001'
const sh = (o: object) => `printf '%s\\n' '${JSON.stringify(o)}'`
const message = (context: number, stop: string) =>
  [
    sh({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { model: 'm', usage: {} } },
    }),
    sh({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: {
        type: 'message_delta',
        delta: { stop_reason: stop },
        usage: { input_tokens: context },
      },
    }),
  ].join('\n')
const said = (text: string) =>
  sh({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { model: 'm', content: [{ type: 'text', text }] },
  })
const result = (text: string, cost: number) =>
  sh({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    total_cost_usd: cost,
    modelUsage: {
      m: {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: cost,
      },
    },
  })
const GONE = sh({
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  num_turns: 0,
  result: '',
})
const INIT = `printf '{"type":"system","subtype":"init","session_id":"%s"}\\n' "$4"`
const waitRead = (n: number) => `while [ ! -f "$BOARD_RUN_DIR/read-${n}" ]; do sleep 0.01; done`
const COMMIT =
  'c=$(git commit-tree "$(git rev-parse HEAD^{tree})" -p HEAD -m "first session work"); git update-ref HEAD "$c"'

type Second = 'ok' | 'shutdown'
interface Options {
  /** What the session after the first does: ends by itself, or is stopped by a shutdown. */
  second?: Second
  /** The runner's code moves during the first session. */
  moves?: boolean
}

/**
 * One stand-in for `claude`, by the number of its call. The first crosses the ceiling, commits,
 * and when ended leaves a path uncommitted and an excluded one, with a result of its own. A
 * resumed session is gone. Any other call ends by itself.
 */
function standIn(options: Options): string {
  const path = join(mkdtempSync(join(tmpdir(), 'claude-')), 'claude')
  const body = `#!/bin/sh
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@x
n=$(cat "$BOARD_RUN_DIR/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$BOARD_RUN_DIR/n"
printf '%s' "$2" > "$BOARD_RUN_DIR/prompt-$n"
if [ "$3" = "--resume" ]; then ${GONE}; exit 1; fi
if [ $n = 1 ]; then
  ${options.moves === true ? 'touch "$BOARD_RUN_DIR/moved"' : ':'}
  finish() { kill $SP 2>/dev/null; echo half > half.txt; echo log > setup.log; ${result('first', 0.5)}; exit 0; }
  trap finish TERM
  ${INIT}
  ${message(60_000, 'tool_use')}
  ${message(160_000, 'tool_use')}
  ${said('last words of the first session')}
  ${waitRead(1)}
  ${COMMIT}
  ${message(170_000, 'tool_use')}
  sleep 30 & SP=$!; wait $SP
fi
${options.second === 'shutdown' ? `if [ $n = 2 ]; then touch "$BOARD_RUN_DIR/stop-now"; exec sleep 30; fi` : ':'}
${INIT}
${message(1_000, 'end_turn')}
${result('second done', 0.25)}
`
  writeFileSync(path, body)
  chmodSync(path, 0o755)
  return path
}

function setUp(options: Options = {}) {
  useTestGitIdentity()
  const { repo } = targetRepository()
  const runDir = mkdtempSync(join(tmpdir(), 'rundir-'))
  prepareRunDir(runDir)
  writeExcluded(runDir, ['setup.log'])
  const sent: RunnerEvent[] = []
  const api = {
    issueToken: async () => 't',
    retire: async () => undefined,
    sendEvents: async (_t: string, events: RunnerEvent[]) => {
      sent.push(...events)
      return events.length
    },
    phaseHasMessages: async () => true,
  } as unknown as BoardApi
  let reads = 0
  const ceilingExec: Exec = async (cmd, args, o) => {
    const out = await realExec(cmd, args, o)
    if (args.includes('status')) writeFileSync(join(runDir, `read-${(reads += 1)}`), '')
    return out
  }
  const phases: Phases = {
    start: (input, deps, ids, commits) => startPhase(input, { ...deps, ceilingExec }, ids, commits),
    resume: (record, message, io, deps, commits) =>
      continuePhase(record, message, io, { ...deps, ceilingExec }, commits),
    restart: (record, handoff, io, deps, commits) =>
      restartPhase(record, handoff, io, { ...deps, ceilingExec }, commits),
    rollover: (record, prompt, io, deps, commits) =>
      rolloverPhase(record, prompt, io, { ...deps, ceilingExec }, commits),
    end: endPhase,
  }
  let shutdown = new AbortController()
  const config: RunnerConfig = {
    boardUrl: 'http://127.0.0.1:1',
    runnerKey: 'k',
    runnerId: 'r',
    claudeBin: standIn(options),
    ghBin: 'gh',
    home: tmpdir(),
    testTimeoutMs: 1000,
    claimWaitMs: 1,
    heartbeatMs: 1000,
    pauseGraceMs: 500,
    stopGraceMs: 3000,
    markerPollMs: 20,
    contextCeilingTokens: 150_000,
    runSlots: 1,
  }
  const deps = (): RunDeps => ({
    api,
    git: new Git(realExec, 'gh'),
    sink: new EventSink(api, join(runDir, 'events.ndjson'), () => 't'),
    setToken: () => undefined,
    phases,
    config,
    runnerCode: 'old',
    currentCode: () => (existsSync(join(runDir, 'moved')) ? 'new' : 'old'),
    signal: new AbortController().signal,
    get shutdown() {
      return shutdown.signal
    },
  })
  const io = { worktree: repo, runDir, budgetUsd: null }
  const run = { id: RUN_ID, kind: 'delivery' } as RunWork
  const start = (): Work => ({ kind: 'start', run }) as Work
  const stage = (work: Work) => {
    const steps = runSteps(work as Extract<Work, { kind: 'start' | 'resume' }>, deps(), io)
    return {
      steps,
      run: () =>
        steps.carry({ repo, branch: null }, async () => {
          steps.state.stage = 'build'
          const done = await steps.phaseStep('build', async () => '<handoff/>', {
            baseBranch: 'main',
          })
          await steps.endPhase(true)
          return { outcome: 'review' as const, extra: { summary: done.record.summary } }
        }),
    }
  }
  const prompt = (n: number) => readFileSync(join(runDir, `prompt-${n}`), 'utf8')
  const checkpoints = () =>
    sent.filter((e) => e.type === 'checkpoint').map((e) => e.payload as unknown as Checkpoint)
  const ceilings = () => sent.filter((e) => e.tool === 'context_ceiling')
  /** Stops the daemon once the second session says it started. */
  const stopWhenAsked = async () => {
    while (!existsSync(join(runDir, 'stop-now'))) await new Promise((done) => setTimeout(done, 10))
    shutdown.abort()
  }
  return {
    repo,
    runDir,
    sent,
    io,
    stage,
    start,
    prompt,
    checkpoints,
    ceilings,
    stopWhenAsked,
    reset: () => (shutdown = new AbortController()),
  }
}

const git = (cwd: string, ...args: string[]) =>
  new Promise<string>((resolve) => {
    void realExec('git', args, { cwd }).then((o) => resolve(o.stdout.trim()))
  })

describe('a Build the context ceiling ends', () => {
  it('AC10, AC12, AC16: carries on in a new session of the same phase row', async () => {
    const h = setUp()
    const work = h.start()
    const staged = h.stage(work)
    expect(await staged.run()).toBe('review')

    const starts = h.sent.filter((e) => e.type === 'phase_start')
    expect(starts).toHaveLength(2)
    const [first, second] = starts
    expect(second?.phase_id).toBe(first?.phase_id)
    expect(second?.payload).toMatchObject({ resumed: true })
    expect(second?.payload.session_id).not.toBe(first?.payload.session_id)

    // The checkpoint before the second process names the second session.
    const named = h.checkpoints().map((c) => c.session?.id)
    expect(named).toContain(second?.payload.session_id)
    expect(h.sent.some((e) => e.type === 'error')).toBe(false)
    expect(h.sent.find((e) => e.type === 'run_end')).toMatchObject({
      payload: { outcome: 'review' },
    })

    const end = h.sent.find((e) => e.type === 'phase_end')
    expect(end?.payload).toMatchObject({
      status: 'succeeded',
      summary_md: 'second done',
      interrupted: true,
      reported_cost: { m: 0.75 },
    })

    // The second prompt: the handoff, then the note.
    const text = h.prompt(2)
    expect(text.startsWith('<handoff/>')).toBe(true)
    expect(text).toContain('first session work')
    expect(text).toContain('half.txt')
    expect(text).not.toContain('setup.log')
    expect(text).toContain('half written')
    expect(text).toContain('last words of the first session')
    expect(text).toContain('Continue from the first plan step the commits do not cover.')

    const [event] = h.ceilings()
    expect(h.ceilings()).toHaveLength(1)
    expect(event).toMatchObject({
      agent: 'runner',
      type: 'tool_call',
      status: 'ok',
      payload: { context: 170_000, ceiling: 150_000, session_id: second?.payload.session_id },
    })
    expect(event?.payload.commit).toBe(await git(h.repo, 'rev-parse', 'HEAD'))
    expect(readRollover(h.runDir)).toBeNull()
  })

  it('AC14, AC15, AC16: a rollover that never started is started again by Resume', async () => {
    const h = setUp({ moves: true })
    expect(await h.stage(h.start()).run()).toBe('released')
    const blocked = h.sent.filter((e) => e.type === 'error').at(-1)
    expect(blocked).toMatchObject({ payload: { blocks: true, cause: 'step_failed' } })
    const last = h.checkpoints().at(-1)
    const record = readRollover(h.runDir)
    expect(record).not.toBeNull()
    expect(last?.session?.id).toBe(record?.sessionId)
    expect(last?.session?.id).not.toBe(record?.endedSessionId)
    expect(h.ceilings()).toHaveLength(1)

    // The runner restarts on its new code, and the run is resumed.
    rmSync(join(h.runDir, 'moved'))
    const resumed: Work = {
      kind: 'resume',
      run: { id: RUN_ID, kind: 'delivery' } as RunWork,
      checkpoint: last as Checkpoint,
      message: 'You were interrupted. Continue from where you stopped.',
      allowed_files: [],
    }
    const out = await h.stage(resumed).run()
    expect(out).toBe('review')
    expect(h.sent.find((e) => e.type === 'run_end')).toMatchObject({
      payload: { outcome: 'review' },
    })
    expect(h.sent.filter((e) => e.type === 'run_end')[0]?.payload.reason).toBeUndefined()
    // Calls: the first session, the resumed one found gone, the third as a rollover.
    expect(h.prompt(3)).toContain('last words of the first session')
    expect(h.prompt(3).startsWith('<handoff/>')).toBe(true)
    expect(h.prompt(3)).toContain('first session work')
    expect(h.ceilings()).toHaveLength(2)
    const sessions = h.ceilings().map((e) => e.payload.session_id)
    expect(new Set(sessions).size).toBe(2)
    expect(sessions[1]).not.toBe(record?.sessionId)
  })

  it('AC15: a rollover stopped by a shutdown before it wrote a message is rolled over again', async () => {
    const h = setUp({ second: 'shutdown' })
    const stopping = h.stopWhenAsked()
    expect(await h.stage(h.start()).run()).toBe('released')
    await stopping
    expect(h.sent.filter((e) => e.type === 'error').at(-1)).toMatchObject({
      payload: { blocks: true, cause: 'runner_stopped' },
    })
    const last = h.checkpoints().at(-1)
    expect(readRollover(h.runDir)?.sessionId).toBe(last?.session?.id)

    // A new daemon over the same run: the session is gone, and the record names it.
    h.reset()
    const resumed: Work = {
      kind: 'resume',
      run: { id: RUN_ID, kind: 'delivery' } as RunWork,
      checkpoint: last as Checkpoint,
      message: 'You were interrupted. Continue from where you stopped.',
      allowed_files: [],
    }
    expect(await h.stage(resumed).run()).toBe('review')
    expect(h.prompt(4)).toContain('last words of the first session')
    expect(h.ceilings()).toHaveLength(2)
  })
})
