import { randomUUID } from 'node:crypto'
import type { RunnerEvent, SessionTotals, Usage } from '../contract.js'
import { newEvent } from '../sink.js'

interface ApiUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: { ephemeral_5m_input_tokens?: number }
  iterations?: { cache_creation?: { ephemeral_5m_input_tokens?: number } }[]
}

export interface ModelUsage {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  costUSD: number
}

export interface ResultInfo {
  text: string
  isError: boolean
  subtype: string
  turns: number
  /** The result's `api_error_status`, when it has one. */
  apiErrorStatus: number | null
  /** The result's `terminal_reason`, when it has one. */
  terminalReason: string | null
  totalCostUsd: number
  modelUsage: Record<string, ModelUsage>
}

type Line = Record<string, unknown>
const record = (value: unknown): Line | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Line) : undefined
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/**
 * The five-minute part of a usage's cache writes: its own `cache_creation` breakdown, else the
 * sum of its iterations', else `fallback` (the message's start). Never above the writes.
 */
const fiveMinutes = (u: ApiUsage | undefined, fallback = 0): number => {
  const own = record(u?.cache_creation)?.ephemeral_5m_input_tokens
  let found: number | undefined = typeof own === 'number' ? num(own) : undefined
  if (found === undefined && Array.isArray(u?.iterations)) {
    const parts = u.iterations
      .map((it) => record(record(it)?.cache_creation)?.ephemeral_5m_input_tokens)
      .filter((v): v is number => typeof v === 'number')
    if (parts.length > 0) found = parts.reduce((a, b) => a + num(b), 0)
  }
  return Math.min(found ?? fallback, num(u?.cache_creation_input_tokens))
}

const toUsage = (u: ApiUsage | undefined, fallback = 0): Usage => ({
  input: num(u?.input_tokens),
  output: num(u?.output_tokens),
  cache_read: num(u?.cache_read_input_tokens),
  cache_write: num(u?.cache_creation_input_tokens),
  cache_write_5m: fiveMinutes(u, fallback),
})

/** The last `rate_limit_event` whose status was `rejected`. */
export interface RejectedLimit {
  window: 'five_hour' | 'seven_day' | null
  /** Epoch seconds, as Claude Code reports it. */
  resetsAt: number | null
}

/** Claude Code's own assistant message, written when the API refused a request. */
export interface SyntheticMessage {
  error: string | null
  apiError: boolean
  text: string
}

const ZERO: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_5m: 0 }

/**
 * Turns one `claude -p` process's stream-json into usage events, so that their sum per model is
 * exactly the `modelUsage` of the process's last result. See slice 1's plan, Task 16, for which
 * line carries what; the rules were read off recordings, not documentation.
 *
 * A resumed process reports its session's totals so far, not its own (slice 2 spec, §3). Its
 * normalizer is given the totals the session's previous result reported, its `baseline`, and
 * counts only what lies beyond them.
 */
export class StreamNormalizer {
  sessionId: string | null = null
  /** The Claude Code version the `init` line reports; null before it, or when it is not text. */
  version: string | null = null
  result: ResultInfo | null = null
  rejected: RejectedLimit | null = null
  /** The main session's synthetic message, while no ordinary message has followed it. */
  synthetic: SyntheticMessage | null = null
  /**
   * The last main-session message: its context (`input + cache_read + cache_write`) and the
   * `stop_reason` of its delta. A new object per message, so a caller sees a message end.
   */
  lastMessage: { context: number; stopReason: string | null } | null = null
  /** The text of the main session's last ordinary assistant message that had any. */
  lastText: string | null = null
  private current: { model: string; usage: Usage } | undefined
  private readonly attributed = new Map<string, Usage>()
  private readonly clock: () => Date
  private readonly newId: () => string

  constructor(
    private readonly options: {
      runId: string
      phaseId: string
      agent: string
      /** The session's totals as its previous process's result reported them. */
      baseline?: Record<string, SessionTotals>
      clock?: () => Date
      newId?: () => string
    },
  ) {
    this.clock = options.clock ?? (() => new Date())
    this.newId = options.newId ?? randomUUID
  }

  private emit(
    agent: string,
    model: string,
    usage: Usage,
    payload: Record<string, unknown>,
  ): RunnerEvent {
    const sum = this.attributed.get(model) ?? ZERO
    this.attributed.set(model, {
      input: sum.input + usage.input,
      output: sum.output + usage.output,
      cache_read: sum.cache_read + usage.cache_read,
      cache_write: sum.cache_write + usage.cache_write,
      cache_write_5m: sum.cache_write_5m + usage.cache_write_5m,
    })
    return newEvent(
      { runId: this.options.runId, phaseId: this.options.phaseId, type: 'message', agent, model },
      { usage, payload },
      this.clock,
      this.newId,
    )
  }

  push(raw: unknown): RunnerEvent[] {
    const line = record(raw)
    if (line === undefined) return []
    switch (line.type) {
      case 'system':
        if (line.subtype === 'init') {
          if (typeof line.session_id === 'string') this.sessionId = line.session_id
          this.version =
            typeof line.claude_code_version === 'string' ? line.claude_code_version : null
        }
        return []
      case 'stream_event': {
        if (line.parent_tool_use_id !== null && line.parent_tool_use_id !== undefined) return []
        const event = record(line.event)
        if (event?.type === 'message_start') {
          const message = record(event.message)
          this.current = {
            model: typeof message?.model === 'string' ? message.model : 'unknown',
            usage: toUsage(record(message?.usage) as ApiUsage | undefined),
          }
          return []
        }
        if (event?.type === 'message_delta' && this.current !== undefined) {
          const usage = toUsage(
            record(event.usage) as ApiUsage | undefined,
            this.current.usage.cache_write_5m,
          )
          const model = this.current.model
          this.current = undefined
          const stop = record(event.delta)?.stop_reason
          this.lastMessage = {
            context: usage.input + usage.cache_read + usage.cache_write,
            stopReason: typeof stop === 'string' ? stop : null,
          }
          return [this.emit(this.options.agent, model, usage, {})]
        }
        return []
      }
      case 'user': {
        const result = record(line.tool_use_result)
        if (
          result === undefined ||
          typeof result.agentType !== 'string' ||
          record(result.usage) === undefined
        )
          return []
        const message = record(line.message)
        const content = Array.isArray(message?.content) ? message.content : []
        const toolResult = content.map(record).find((block) => block?.type === 'tool_result')
        return [
          this.emit(
            result.agentType,
            typeof result.resolvedModel === 'string' ? result.resolvedModel : 'unknown',
            toUsage(record(result.usage) as ApiUsage),
            {
              subagent_id: result.agentId ?? null,
              tool_use_id: toolResult?.tool_use_id ?? null,
            },
          ),
        ]
      }
      case 'rate_limit_event': {
        const info = record(line.rate_limit_info)
        if (info?.status !== 'rejected') return []
        const type = info.rateLimitType
        this.rejected = {
          window: type === 'five_hour' || type === 'seven_day' ? type : null,
          resetsAt:
            typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt)
              ? info.resetsAt
              : null,
        }
        return []
      }
      case 'assistant': {
        // A subagent's refused request is its own; the main session may carry on past it.
        if (line.parent_tool_use_id !== null && line.parent_tool_use_id !== undefined) return []
        const message = record(line.message)
        const error = typeof line.error === 'string' ? line.error : null
        const apiError = line.is_api_error_message === true || line.isApiErrorMessage === true
        if (error === null && !apiError && message?.model !== '<synthetic>') {
          // An ordinary message after a synthetic one: Claude Code recovered from that refusal.
          this.synthetic = null
          const content = Array.isArray(message?.content) ? message.content : []
          const said = content
            .map(record)
            .map((block) =>
              block?.type === 'text' && typeof block.text === 'string' ? block.text : '',
            )
            .join('')
          if (said !== '') this.lastText = said
          return []
        }
        const content = Array.isArray(message?.content) ? message.content : []
        const text = content
          .map(record)
          .map((block) =>
            block?.type === 'text' && typeof block.text === 'string' ? block.text : '',
          )
          .join('')
        this.synthetic = { error, apiError, text }
        return []
      }
      case 'result': {
        const usage = record(line.modelUsage) ?? {}
        const modelUsage: Record<string, ModelUsage> = {}
        for (const [model, value] of Object.entries(usage)) {
          const u = record(value) ?? {}
          modelUsage[model] = {
            inputTokens: num(u.inputTokens),
            outputTokens: num(u.outputTokens),
            cacheReadInputTokens: num(u.cacheReadInputTokens),
            cacheCreationInputTokens: num(u.cacheCreationInputTokens),
            costUSD: num(u.costUSD),
          }
        }
        this.result = {
          text: typeof line.result === 'string' ? line.result : '',
          isError: line.is_error === true,
          subtype: typeof line.subtype === 'string' ? line.subtype : 'unknown',
          turns: num(line.num_turns),
          apiErrorStatus: typeof line.api_error_status === 'number' ? line.api_error_status : null,
          terminalReason: typeof line.terminal_reason === 'string' ? line.terminal_reason : null,
          totalCostUsd: num(line.total_cost_usd),
          modelUsage,
        }
        return []
      }
      default:
        return []
    }
  }

  /**
   * What the stream left unsaid when the process ended. A message still open — its process
   * stopped before the message's `message_delta` — is recorded from its `message_start`, marked
   * `cut`: its output count there is a floor (slice 2 spec, §3, fact 9). Then the remainder per
   * model: Claude Code's own calls and background subagents, beyond the session's baseline.
   */
  finish(): RunnerEvent[] {
    const events: RunnerEvent[] = []
    if (this.current !== undefined) {
      const { model, usage } = this.current
      this.current = undefined
      events.push(this.emit(this.options.agent, model, usage, { cut: true }))
    }
    if (this.result === null) return events
    for (const [model, total] of Object.entries(this.result.modelUsage)) {
      const done = this.attributed.get(model) ?? ZERO
      const before = this.options.baseline?.[model] ?? { ...ZERO, usd: 0 }
      const rest: Usage = {
        input: Math.max(0, total.inputTokens - before.input - done.input),
        output: Math.max(0, total.outputTokens - before.output - done.output),
        cache_read: Math.max(0, total.cacheReadInputTokens - before.cache_read - done.cache_read),
        cache_write: Math.max(
          0,
          total.cacheCreationInputTokens - before.cache_write - done.cache_write,
        ),
        cache_write_5m: 0,
      }
      if (rest.input + rest.output + rest.cache_read + rest.cache_write > 0) {
        events.push(this.emit('claude-code', model, rest, { unattributed: true }))
      }
    }
    return events
  }

  /** This process's share of Claude Code's own cost per model: its total less the baseline's. */
  reportedCost(): Record<string, number> {
    return Object.fromEntries(
      Object.entries(this.result?.modelUsage ?? {}).map(([model, u]) => [
        model,
        Math.max(0, u.costUSD - (this.options.baseline?.[model]?.usd ?? 0)),
      ]),
    )
  }

  /** The session's totals as this process's result reported them: the next process's baseline. */
  totals(): Record<string, SessionTotals> | null {
    if (this.result === null) return null
    return Object.fromEntries(
      Object.entries(this.result.modelUsage).map(([model, u]) => [
        model,
        {
          input: u.inputTokens,
          output: u.outputTokens,
          cache_read: u.cacheReadInputTokens,
          cache_write: u.cacheCreationInputTokens,
          usd: u.costUSD,
        },
      ]),
    )
  }

  /**
   * `claude --resume` found no conversation: Claude Code deleted it, or its first process was
   * killed before writing one (slice 2 spec, §3, facts 10 and 12).
   */
  get sessionGone(): boolean {
    return (
      this.result !== null &&
      this.result.isError &&
      this.result.subtype === 'error_during_execution' &&
      this.result.turns === 0
    )
  }
}
