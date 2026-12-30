/**
 * The runner's copy of the server's wire shapes. The scenario tests run the runner against the
 * real server; they are what catches the two drifting apart. Change both in one commit.
 */
export type PhaseName =
  'spec' | 'plan' | 'build' | 'verify' | 'title' | 'help' | 'rephrase' | 'ideas' | 'mockup'

/** A run's kind: a title or rephrase run suggests text for the task and makes no move. */
export type RunKind = 'spec' | 'delivery' | 'title' | 'rephrase'

/** One helper session beside a paused run, as the board's help claim hands it over. */
export interface HelpWork {
  id: string
  mode:
    | 'suggest'
    | 'suggest_all'
    | 'explain'
    | 'review'
    | 'restate'
    | 'recommend'
    | 'check'
    | 'advise'
    | 'code_review'
  /** `question` for a help with a waiting request; the others are decisions of the card. */
  decision?: 'question' | 'spec_review' | 'stopped_run' | 'mark_done' | 'proposal' | 'pull_request'
  subject?: Record<string, unknown> | null
  approval_id: string | null
  question_index: number | null
  /** What a decision help works in; null for a question help. */
  decision_work?: {
    repo_path: string
    /** The board keeps this clone; absent from an older board, meaning false. */
    repo_kept?: boolean
    github_repo?: string
    base_branch: string
    links: LinkedProject[]
    checkout:
      | { source: 'base' }
      | { source: 'pr_branch'; branch: string }
      | { source: 'pull_request'; branch: string; test_output: string | null }
      | { source: 'paused_run'; run_id: string }
  } | null
  /** Chosen by the board, so it can close the phase of a help whose process is lost. */
  phase_id: string
  /** Counts the run's helps, the first being 1. */
  attempt: number
  run: {
    id: string
    number: number
    worktree_path: string | null
    /** Null for the help of an idea, which belongs to a project and its ideas run. */
    task: { id: string; key: string; title: string; budget_usd: number | null } | null
    /** The project; absent from a board that predates ideas. */
    project?: { key: string; name: string }
    /** The ideas run an idea's help is about; null for a task's help. */
    ideas_run?: { number: number } | null
    /** The mockup or kits run a mockup help is about, named as the fake session reads it. */
    mockup_help?: { key: string; title: string } | null
  }
}

/** The kit a mockup is drawn in: a registry package or a checkout's kit, or plain HTML. */
export type MockupKit =
  | { kind: 'plain' }
  | {
      kind: 'kit'
      name: string
      registry: string | null
      source: string
      version: string | null
      deprecated?: string
    }

/** One mockup request, as the board's mockup claim hands it over: a project, no task. */
export interface MockupWork {
  run: {
    id: string
    number: number
    request: 'kits' | 'draw'
    note: string | null
    worktree_path: string | null
  }
  project: {
    key: string
    name: string
    repo_path: string
    repo_kept?: boolean
    github_repo?: string
    base_branch: string
  }
  links: LinkedProject[]
  draw: {
    mockup_number: number
    title: string
    brief: string
    kit: MockupKit | null
    round: number
    note: string | null
    base_variant_id: string | null
  } | null
}

/** One ideas request, as the board's ideas claim hands it over: a project, no task. */
export interface IdeasWork {
  run: { id: string; number: number; note: string | null; worktree_path: string | null }
  project: {
    key: string
    name: string
    repo_path: string
    repo_kept?: boolean
    github_repo?: string
    base_branch: string
  }
  links: LinkedProject[]
}
export type EventType =
  /**
   * A Build's phase_start (fresh, resumed or restarted) carries `base_commits` in its payload: the
   * full merge-base of HEAD and origin/<base>, then the full commit of origin/<base> when it
   * differs. The server validates it and reads it back to check a base run's commit.
   */
  | 'phase_start'
  | 'phase_end'
  | 'message'
  | 'tool_call'
  | 'subagent_start'
  | 'subagent_stop'
  | 'approval_requested'
  | 'approval_answered'
  | 'checkpoint'
  | 'error'
  | 'run_end'

export interface Usage {
  input: number
  output: number
  cache_read: number
  cache_write: number
  /** The part of `cache_write` written at the five-minute rate; the rest is one-hour. */
  cache_write_5m: number
}

export interface RunnerEvent {
  id: string
  run_id: string
  phase_id: string | null
  ts: string
  type: EventType
  agent: string | null
  model: string | null
  tool: string | null
  target: string | null
  status: string | null
  duration_ms: number | null
  usage: Usage
  payload: Record<string, unknown>
}

export interface SpecCriterion {
  id: string
  requirements: string[]
  text: string
}

/** A delivery run's stages, and a spec run's `prepare` then `spec`. */
export type Stage =
  'prepare' | 'spec' | 'rephrase' | 'plan' | 'build' | 'tests' | 'verify' | 'push' | 'pr'

export interface SessionTotals {
  input: number
  output: number
  cache_read: number
  cache_write: number
  usd: number
}

/** Where a run stands, as the runner last reported it: what a resume starts from. */
export interface Checkpoint {
  stage: Stage
  attempt: number
  phase_id: string | null
  session: {
    id: string
    baseline: Record<string, SessionTotals>
    reported: Record<string, number>
    /** A process of the phase was stopped: kept here so the next runner reports it (§7). */
    interrupted?: boolean
  } | null
  head: string | null
  plan_artifact_id: string | null
  failing_report_id: string | null
}

export interface LinkedProject {
  key: string
  name: string
  note: string
  repo_path: string
  /** The board keeps this clone; absent from an older board, meaning false. */
  repo_kept?: boolean
  github_repo: string
  base_branch: string
}

/** What an isolated run's container is made from and given: the project's settings now. */
export interface Isolation {
  run_image: string | null
  container_env: string[]
}

export interface RunWork {
  id: string
  number: number
  kind: RunKind
  /** A delivery run's approved version; a spec run's version it redrafts, or null. */
  spec_version: number | null
  /** What the owner asked a redraft to change. */
  note: string | null
  /** A spec run's: the project's spec lessons, in order; absent with none or from an older board. */
  lessons?: string[]
  /** A spec run queued from Failed: the newest delivery run and why it failed; absent from an older board. */
  failed_run?: { run: number; reason: string } | null
  /** A rephrase run's: the description as it stood when queued; absent from an older board. */
  base_md?: string | null
  /** A run of a Start task; absent from an older board and every other task, meaning false. */
  start?: boolean
  task: {
    id: string
    key: string
    title: string
    description_md: string
    budget_usd: number | null
  }
  /** The spec at `spec_version`: null for a first draft. */
  spec: {
    version: number
    body_md: string
    criteria: SpecCriterion[]
    /** The owner's note for the planner, given at the spec gate; null or absent when none. */
    approval_note?: string | null
    /** The version's prototype page; null or absent when it has none (an older board). */
    prototype?: { html: string; states: string[]; kit_gaps: string[] } | null
  } | null
  /** The design a spec run's task was filed from; null or absent for any other run. */
  mockup?: {
    number: number
    kit: MockupKit | null
    approximates: boolean
    note: string | null
    variant: { label: string; html: string; states: string[]; kit_gaps: string[] }
  } | null
  project: {
    key: string
    repo_path: string
    /** The board keeps this clone; absent from an older board, meaning false. */
    repo_kept?: boolean
    github_repo: string
    base_branch: string
    /**
     * A delivery run's value is the run's fixed text, set at its first claim, not the
     * project's; a spec run's is the task's chosen command, else the project's default.
     */
    test_command: string
    setup_command: string | null
    /** Seconds the setup and test commands may each run; absent from an older board, meaning 1800. */
    test_timeout_seconds?: number
  }
  /** The projects this one links to, read-only, ordered by key; absent from an older board. */
  links?: LinkedProject[]
  /**
   * Set for a run carried in a clone and a container of its own; null, or absent from an older
   * board, for one carried on this machine.
   */
  isolation?: Isolation | null
  /**
   * Earlier plans for a planner starting again, plus those a worded answer refers to
   * (`referenced`); absent from an older board. Answers count on every spec version.
   */
  previous_plans?: {
    run: number
    spec_version?: number
    accepted: boolean
    body_md: string
    revision?: number
    referenced?: boolean
  }[]
  /**
   * The owner's words at plan gates, with the revision of the plan each was written against;
   * absent from an older board. Given on every spec version.
   */
  plan_answers?: {
    run: number
    spec_version?: number
    approved: boolean
    text: string
    revision?: number | null
  }[]
  /** The owner's Build-time answers on every spec version; absent from an older board. */
  build_answers?: {
    run: number
    spec_version?: number
    kind: string
    decision: string
    request: string
    text: string
  }[]
  /** The owner's note on the approved plan, given with Approve plan; absent from an older board. */
  plan_note?: string | null
  /** The plan a Re-run copied into this run: no planner starts. Absent from an older board. */
  kept_plan?: { artifact_id: string; from_run: number } | null
  /**
   * The name the run's branch has on origin when the usual one was taken; null when none was
   * saved, and absent from an older board. A continuing run has none.
   */
  remote_branch?: string | null
  /**
   * A send-back's: the run it continues and the branch and pull request it works on, and the
   * runs whose work is on the branch, nearest first. Absent or null for any other run.
   */
  continues?: {
    run: number
    branch: string
    pr_number: number
    pr_url: string | null
    chain: { id: string; number: number }[]
  } | null
}

export type Work =
  | {
      kind: 'start'
      run: RunWork
      /** A continuing run's: what the runs it continues were allowed. */
      allowed_files?: string[]
      approved_migrations?: unknown
    }
  | {
      kind: 'resume'
      run: RunWork
      checkpoint: Checkpoint
      message: string | null
      allowed_files: string[]
      /**
       * Migrations the owner approved for this run, as `{ path, content }`; absent from an older
       * board. Typed `unknown` because a board in the old form sends plain strings, which the
       * delivery run checks and refuses.
       */
      approved_migrations?: unknown
    }
  | {
      kind: 'cleanup'
      run: {
        id: string
        repo_path: string
        worktree_path: string | null
        /** Whether the run had a clone and a container; absent from an older board. */
        isolated?: boolean
        project_key?: string
      }
    }

export type StartWork = Extract<Work, { kind: 'start' }>

/**
 * A claim as the board sends it: a hosted board names no path of its own machine, so every
 * `repo_path` may be null until `own-clone.ts` fills it.
 */
export type Claimed<T> = T extends (infer U)[]
  ? Claimed<U>[]
  : T extends object
    ? { [K in keyof T]: K extends 'repo_path' ? string | null : Claimed<T[K]> }
    : T

export interface PlanData {
  summary: string
  confidence: 'high' | 'medium' | 'low'
  steps: { title: string; requirements: string[]; files: string[]; estimate_usd?: number }[]
  checks: { criterion: string; how: string }[]
  /** Criteria the owner withdrew at the plan gate; absent from an older board. */
  withdrawn?: { criterion: string; answer: string }[]
}

export interface ReportData {
  summary: string
  criteria: { id: string; status: 'pass' | 'fail' | 'owner' | 'withdrawn'; evidence: string }[]
  /** Set by the server from the accepted plan; absent from an older board. */
  withdrawn?: { criterion: string; answer: string }[]
  /** The verifier's verdict on each point of the owner's notes; absent from an older board. */
  notes?: {
    note: 'approval' | 'plan'
    point: string
    status: 'kept' | 'dropped' | 'ruled_out' | 'owner'
    evidence: string
  }[]
  /** The tests the verifier wrote for each criterion and what proves them; absent from an older report. */
  proofs?: {
    criterion: string
    test: string
    proof: 'entry' | 'none'
    build_attempt?: number
    run?: number
  }[]
}

export interface ArtifactView {
  id: string
  kind: 'plan' | 'verify_report' | 'pr' | 'title' | 'build_report'
  phase_id: string | null
  body_md: string
  uri: string | null
  data: unknown
  copied_from_run?: number | null
}

export interface RunView {
  id: string
  status: string
  phases: {
    id: string
    name: PhaseName
    attempt: number
    status: string
    summary_md: string | null
  }[]
  artifacts: ArtifactView[]
}

export const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cache_write_5m: 0,
}
