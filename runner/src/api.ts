import type { SignInAnswer } from './claude-env.js'
import type {
  Claimed,
  HelpWork,
  IdeasWork,
  MockupWork,
  RunKind,
  RunnerEvent,
  RunView,
  Work,
} from './contract.js'

import type { BoardSettingsAnswer } from './settings.js'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown = undefined,
  ) {
    super(message)
  }
}

/**
 * Whether a hosted board refused the runner's own key: it takes registered runners' keys only, and
 * says so. Any other `401`, a run token's included, carries no such detail.
 */
export const isRefusedKey = (error: unknown): boolean =>
  error instanceof ApiError &&
  error.status === 401 &&
  (error.body as { details?: { runner_keys?: unknown } } | undefined)?.details?.runner_keys ===
    'registered'

/** Every request but a claim, whose own wait comes first. */
const REQUEST_TIMEOUT_MS = 30_000
const CLAIM_MARGIN_MS = 10_000

export class BoardApi {
  constructor(
    private readonly baseUrl: string,
    private readonly runnerKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /**
   * A request the board never answers — a connection left dead by a sleep — fails after
   * `timeoutMs` as a `TypeError`, as an unreachable board does, so callers retry it alike.
   */
  private async call<T>(
    method: string,
    path: string,
    credential: string | undefined,
    body?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (error) {
      if (controller.signal.aborted)
        throw new TypeError(`${method} ${path}: the board did not answer within ${timeoutMs} ms`)
      throw error
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      const text = await response.text()
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        body = undefined
      }
      throw new ApiError(
        response.status,
        `${method} ${path} answered ${response.status}: ${text}`,
        body,
      )
    }
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T)
  }

  /** `kinds` limits the claim to those run kinds; absent, the board offers `spec` and `delivery`. */
  async claim(
    runnerId: string,
    waitMs: number,
    kinds?: readonly RunKind[],
  ): Promise<Claimed<Work> | null> {
    return (
      await this.call<{ work: Claimed<Work> | null }>(
        'POST',
        '/api/runner/claim',
        this.runnerKey,
        { runner_id: runnerId, wait_ms: waitMs, ...(kinds === undefined ? {} : { kinds }) },
        waitMs + CLAIM_MARGIN_MS,
      )
    ).work
  }

  /** The board-wide values a piece of work is carried with. */
  settings(): Promise<BoardSettingsAnswer> {
    return this.call('GET', '/api/runner/settings', this.runnerKey)
  }

  /** How a project's Claude Code processes sign in; the answer holds a token, kept by no one. */
  claudeSignIn(project: string): Promise<SignInAnswer> {
    return this.call('POST', '/api/runner/claude-sign-in', this.runnerKey, { project })
  }

  /** The runs to stop, and the runs the board paused (spec §6, §8). */
  heartbeat(runnerId: string, runIds: string[]): Promise<{ cancel: string[]; pause: string[] }> {
    return this.call('POST', '/api/runner/heartbeat', this.runnerKey, {
      runner_id: runnerId,
      run_ids: runIds,
    })
  }

  async claimHelp(runnerId: string, waitMs: number): Promise<Claimed<HelpWork> | null> {
    return (
      await this.call<{ help: Claimed<HelpWork> | null }>(
        'POST',
        '/api/runner/helps/claim',
        this.runnerKey,
        { runner_id: runnerId, wait_ms: waitMs },
        waitMs + CLAIM_MARGIN_MS,
      )
    ).help
  }

  /** Which of these help runs have ended, so their leftovers can be removed. */
  async helpsEnded(runIds: string[]): Promise<string[]> {
    return (
      await this.call<{ ended: string[] }>('POST', '/api/runner/helps/ended', this.runnerKey, {
        run_ids: runIds,
      })
    ).ended
  }

  /** A help's own heartbeat; the board names the helps to end. */
  helpHeartbeat(runnerId: string, helpIds: string[]): Promise<{ stop: string[] }> {
    return this.call('POST', '/api/runner/helps/heartbeat', this.runnerKey, {
      runner_id: runnerId,
      help_ids: helpIds,
    })
  }

  async issueHelpToken(helpId: string): Promise<string> {
    return (
      await this.call<{ token: string }>(
        'POST',
        `/api/runner/helps/${helpId}/tokens`,
        this.runnerKey,
      )
    ).token
  }

  /** The process ended without a result. The board ignores it for a help that saved or stopped. */
  async failHelp(helpId: string, reason: string): Promise<void> {
    await this.call<void>('POST', `/api/runner/helps/${helpId}/fail`, this.runnerKey, { reason })
  }

  /** Gives a claimed help back: it is queued again, for any daemon to claim. */
  async releaseHelp(helpId: string, runnerId: string): Promise<void> {
    await this.call<void>('POST', `/api/runner/helps/${helpId}/release`, this.runnerKey, {
      runner_id: runnerId,
    })
  }

  /** Takes the oldest queued ideas run: its own lane, never the main claim. */
  async claimIdeas(runnerId: string, waitMs: number): Promise<Claimed<IdeasWork> | null> {
    return (
      await this.call<{ ideas: Claimed<IdeasWork> | null }>(
        'POST',
        '/api/runner/ideas/claim',
        this.runnerKey,
        { runner_id: runnerId, wait_ms: waitMs },
        waitMs + CLAIM_MARGIN_MS,
      )
    ).ideas
  }

  /** Which of these ideas runs have ended, so their leftovers can be removed. */
  async ideasEnded(runIds: string[]): Promise<string[]> {
    return (
      await this.call<{ ended: string[] }>('POST', '/api/runner/ideas/ended', this.runnerKey, {
        run_ids: runIds,
      })
    ).ended
  }

  /** An ideas run's own heartbeat; the board names the runs to end. */
  ideasHeartbeat(runnerId: string, runIds: string[]): Promise<{ stop: string[] }> {
    return this.call('POST', '/api/runner/ideas/heartbeat', this.runnerKey, {
      runner_id: runnerId,
      run_ids: runIds,
    })
  }

  async issueIdeasToken(runId: string): Promise<string> {
    return (
      await this.call<{ token: string }>(
        'POST',
        `/api/runner/ideas/${runId}/tokens`,
        this.runnerKey,
      )
    ).token
  }

  /** The run ended without finishing: failed, with its reason. */
  async failIdeas(runId: string, reason: string): Promise<void> {
    await this.call<void>('POST', `/api/runner/ideas/${runId}/fail`, this.runnerKey, { reason })
  }

  /** Gives a claimed ideas run back: it is queued again. */
  async releaseIdeas(runId: string, runnerId: string): Promise<void> {
    await this.call<void>('POST', `/api/runner/ideas/${runId}/release`, this.runnerKey, {
      runner_id: runnerId,
    })
  }

  /** Takes the oldest queued mockup run: its own lane, never the main claim. */
  async claimMockups(runnerId: string, waitMs: number): Promise<Claimed<MockupWork> | null> {
    return (
      await this.call<{ mockup: Claimed<MockupWork> | null }>(
        'POST',
        '/api/runner/mockups/claim',
        this.runnerKey,
        { runner_id: runnerId, wait_ms: waitMs },
        waitMs + CLAIM_MARGIN_MS,
      )
    ).mockup
  }

  /** Which of these mockup runs have ended, so their leftovers can be removed. */
  async mockupsEnded(runIds: string[]): Promise<string[]> {
    return (
      await this.call<{ ended: string[] }>('POST', '/api/runner/mockups/ended', this.runnerKey, {
        run_ids: runIds,
      })
    ).ended
  }

  /** A mockup run's own heartbeat; the board names the runs to end. */
  mockupsHeartbeat(runnerId: string, runIds: string[]): Promise<{ stop: string[] }> {
    return this.call('POST', '/api/runner/mockups/heartbeat', this.runnerKey, {
      runner_id: runnerId,
      run_ids: runIds,
    })
  }

  async issueMockupToken(runId: string): Promise<string> {
    return (
      await this.call<{ token: string }>(
        'POST',
        `/api/runner/mockups/${runId}/tokens`,
        this.runnerKey,
      )
    ).token
  }

  /** The run ended without finishing: failed, with its reason. */
  async failMockup(runId: string, reason: string): Promise<void> {
    await this.call<void>('POST', `/api/runner/mockups/${runId}/fail`, this.runnerKey, { reason })
  }

  /** Gives a claimed mockup run back: it is queued again. */
  async releaseMockup(runId: string, runnerId: string): Promise<void> {
    await this.call<void>('POST', `/api/runner/mockups/${runId}/release`, this.runnerKey, {
      runner_id: runnerId,
    })
  }

  async issueToken(runId: string): Promise<string> {
    return (
      await this.call<{ token: string }>('POST', `/api/runner/runs/${runId}/tokens`, this.runnerKey)
    ).token
  }

  getRun(runId: string): Promise<RunView> {
    return this.call<RunView>('GET', `/api/runner/runs/${runId}`, this.runnerKey)
  }

  /**
   * Whether the board recorded a message in the phase: a session that is gone and held none was
   * killed before it wrote one, and nothing is lost by starting it again (spec §6).
   */
  async phaseHasMessages(runId: string, phaseId: string): Promise<boolean> {
    let after: string | null = null
    do {
      const query: string = after === null ? '' : `&after=${encodeURIComponent(after)}`
      const page: { events: Pick<RunnerEvent, 'type' | 'phase_id'>[]; next: string | null } =
        await this.call(
          'GET',
          `/api/runner/runs/${runId}/events?limit=1000${query}`,
          this.runnerKey,
        )
      if (page.events.some((e) => e.phase_id === phaseId && e.type === 'message')) return true
      after = page.next
    } while (after !== null)
    return false
  }

  async sendEvents(token: string, events: RunnerEvent[]): Promise<number> {
    return (await this.call<{ accepted: number }>('POST', '/api/runner/events', token, { events }))
      .accepted
  }

  async retire(token: string): Promise<void> {
    await this.call<void>('POST', '/api/runner/tokens/retire', token)
  }
}
