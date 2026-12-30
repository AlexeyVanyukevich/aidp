export const TASK_STATES = [
  'backlog',
  'spec_draft',
  'spec_review',
  'ready',
  'running',
  'needs_approval',
  'review',
  'done',
  'blocked',
  'failed',
] as const
export type TaskState = (typeof TASK_STATES)[number]

export const RUN_STATUSES = [
  'queued',
  'running',
  'paused',
  'blocked',
  'succeeded',
  'failed',
  'cancelled',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/** A run's kind: a spec run drafts, a delivery run delivers, a title run suggests a title, a rephrase
 * run suggests a clearer description, an ideas run proposes tasks for a project. */
export const RUN_KINDS = [
  'spec',
  'delivery',
  'title',
  'rephrase',
  'help',
  'ideas',
  'mockup',
] as const
export type RunKind = (typeof RUN_KINDS)[number]

export const SUGGESTION_STATUSES = ['pending', 'accepted', 'discarded', 'replaced'] as const
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number]

/** `help` is a read-only helper's session beside a paused run; it is never a run's current phase. */
export const PHASE_NAMES = [
  'spec',
  'plan',
  'build',
  'verify',
  'title',
  'help',
  'rephrase',
  'ideas',
  'mockup',
] as const
export type PhaseName = (typeof PHASE_NAMES)[number]

/** A paused phase waits for an answer or a Resume; the same session carries on after it. */
export const PHASE_STATUSES = ['running', 'paused', 'succeeded', 'failed'] as const
export type PhaseStatus = (typeof PHASE_STATUSES)[number]

export const HELP_MODES = [
  'suggest',
  'explain',
  'review',
  'restate',
  'recommend',
  'check',
  'advise',
  'code_review',
  'suggest_all',
  'review_plan',
] as const
export type HelpMode = (typeof HELP_MODES)[number]

/** The modes of a question help; the others belong to a decision of the card. */
export type QuestionHelpMode = 'suggest' | 'explain' | 'suggest_all' | 'review_plan'

/** How a project suggests a batch's answers: every question in one help, or one at a time. */
export const BATCH_SUGGESTS = ['whole', 'one'] as const
export type BatchSuggest = (typeof BATCH_SUGGESTS)[number]

/** What a help advises on: a waiting question, or one of the decisions of a card. */
export const HELP_DECISIONS = [
  'question',
  'spec_review',
  'stopped_run',
  'mark_done',
  'proposal',
  'pull_request',
  'mockup',
] as const
export type HelpDecision = (typeof HELP_DECISIONS)[number]

/** What a decision help recorded when it was created. */
export type HelpSubject =
  | { spec_version: number }
  | { run_id: string; task_state: TaskState; block: BlockCause | null }
  | { task_state: TaskState; spec_version: number | null; delivery_run_id: string | null }
  | { proposal_id: string }
  | { pr_run_id: string }
  | { mockup_id: string }
  | { kits_run: string }

export const HELP_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'stopped'] as const
export type HelpStatus = (typeof HELP_STATUSES)[number]

export const FINDING_DESTINATIONS = ['blocker', 'next_gate', 'outside'] as const
export type FindingDestination = (typeof FINDING_DESTINATIONS)[number]
export const NEXT_STEPS = [
  'merge',
  'merge_and_file',
  'fix_by_hand',
  'rerun_keep',
  'rerun_again',
] as const
export const REVIEW_STEPS = ['approve', 'approve_with_note', 'redraft'] as const
export type ReviewStep = (typeof REVIEW_STEPS)[number]
export type NextStep = (typeof NEXT_STEPS)[number]

/** The shape the board stores for a review at any of the three gates. */
export interface ReviewShape<Kind extends string, Extra> {
  verdict: 'ready' | 'changes'
  blockers: number
  findings: ({
    kind: Kind
    text: string
    destination: FindingDestination
    evidence: string
    title?: string
    /** The key of the project an outside finding belongs to, when not the task's own. */
    project?: string
    /** Set when the help is listed: the task already on the board with the finding's title. */
    on_board?: { key: string; state: string } | null
    choices?: string[]
    recommended?: number
  } & Extra)[]
  unsure: string
}

/** What a helper saved: a suggestion, or a plain restatement in three parts. */
export type HelpResult =
  | {
      mode: 'suggest'
      option_id?: string
      text?: string
      reasoning: string
      unsure: string
    }
  | {
      mode: 'suggest_all'
      answers: {
        question_id: string
        option_id?: string
        text?: string
        reasoning: string
        unsure: string
      }[]
    }
  | {
      mode: 'explain'
      asked: string
      matters: string
      leads_to: string
    }
  | ({
      mode: 'review'
      /** Absent on a review saved before Review spec gave a next step. */
      next_step?: ReviewStep
      reasoning?: string
    } & ReviewShape<
      'missing' | 'contradiction' | 'uncheckable' | 'risk',
      { where?: string; edit?: string }
    >)
  | ({ mode: 'review_plan' } & ReviewShape<
      'uncovered' | 'missing_file' | 'risk' | 'simpler',
      { where?: string }
    >)
  | ({
      mode: 'code_review'
      /** The commit the helper read: HEAD of the worktree, from its `help_checkout` event. */
      commit: string | null
      /** The files the board skipped by name, from the same event; none when it has none. */
      skipped: { path: string; skip: 'lockfile' | 'generated' }[]
      next_step: NextStep
      reasoning: string
    } & ReviewShape<
      'bug' | 'breaks' | 'duplicate' | 'fit' | 'test',
      { where: string; matters: string }
    >)
  | { mode: 'restate'; changes: string; requirements: string; left_out: string }
  | {
      mode: 'recommend'
      why_stopped: string
      action: string
      reasoning: string
      unsure: string
    }
  | {
      mode: 'advise'
      variant: ProposalOutcome
      reasoning: string
      unsure: string
    }
  | {
      mode: 'check'
      checked_against: 'approved_spec' | 'latest_spec' | 'description'
      produced: string
      unfinished: { where?: string; text: string }[]
      unsure: string
    }

export const APPROVAL_STATUSES = ['open', 'answered', 'expired', 'withdrawn'] as const
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]

/** `questions` is a batch: several questions, asked together and answered whole (slice 3). */
export const APPROVAL_KINDS = [
  'question',
  'out_of_plan',
  'migration',
  'plan',
  'questions',
  'proposal',
] as const
export type ApprovalKind = (typeof APPROVAL_KINDS)[number]

/** Why a run is Blocked. The first and last are the server's sweeper's; the others the runner's. */
export const BLOCK_CAUSES = [
  'runner_lost',
  'step_failed',
  'runner_stopped',
  'approval_expired',
  'refused',
  'cannot_run',
] as const
export type BlockCause = (typeof BLOCK_CAUSES)[number]

/**
 * A run's stages: a delivery run's, in order, a spec run's `prepare` then `spec`, and a rephrase
 * run's `prepare` then `rephrase`. A checkpoint names the one it resumes from.
 */
export const STAGES = [
  'prepare',
  'spec',
  'rephrase',
  'plan',
  'build',
  'tests',
  'verify',
  'push',
  'pr',
] as const
export type Stage = (typeof STAGES)[number]

/**
 * Why a spec or delivery run failed, or a round of it did. A `run_failures` row's `cause` is one
 * of these; the runner keeps its own copy of the list and a runner test compares the two.
 */
export const FAILURE_CAUSES = [
  'phase_failed',
  'verify_failed',
  'attempt_limit',
  'no_commit',
  'no_change',
  'test_command',
  'files_gate',
  'base_conflict',
  'build_stopped',
  'git_step',
  'start_failed',
  'board_refused',
  'worktree_gone',
  'pr_closed',
  'cancelled',
  'runner_lost',
  'runner_removed',
  'member_removed',
  'other',
] as const
export type FailureCause = (typeof FAILURE_CAUSES)[number]

export const PENDING_WORK = ['resume', 'cleanup'] as const
export type PendingWork = (typeof PENDING_WORK)[number]

/** One model's usage in a session as Claude Code reported it, with its own cost. */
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
  /** The phase's Claude Code session, its last reported totals, and the cost credited so far. */
  session: {
    id: string
    baseline: Record<string, SessionTotals>
    reported: Record<string, number>
    /** A process of the phase was stopped: kept so the next runner reports it (spec §7). */
    interrupted?: boolean
  } | null
  head: string | null
  plan_artifact_id: string | null
  failing_report_id: string | null
}

export const REFUSAL_KINDS = [
  'usage_limit',
  'sign_in',
  'billing',
  'api_error',
  'no_result',
] as const
export type RefusalKind = (typeof REFUSAL_KINDS)[number]
export const REFUSAL_WINDOWS = ['five_hour', 'seven_day'] as const

/** What a `cannot_run` block says is missing: a machine prerequisite, or the test command itself. */
export const CANNOT_RUN_MISSING = ['prerequisite', 'command'] as const
export type CannotRunMissing = (typeof CANNOT_RUN_MISSING)[number]

export interface Block {
  cause: BlockCause
  stage: Stage | null
  /** A `cannot_run` block: what the run could not find. */
  missing?: CannotRunMissing
  command?: string
  output?: string
  /** A `step_failed` block on a setup or test command: how it ended, and the limit it ran under. */
  exit_code?: number | null
  timed_out?: boolean
  timeout_seconds?: number
  /** A block on a setup or test command's result: how long the machine slept while it ran. */
  slept_ms?: number
  /** A `refused` block: something outside the run refused it. */
  refusal?: RefusalKind
  /** A `sign_in` refusal while a Claude account was chosen: the account's name, never its token. */
  account?: string
  message?: string
  api_status?: number | null
  window?: (typeof REFUSAL_WINDOWS)[number] | null
  resets_at?: string | null
  /** When the board resumes the run by itself; set only while the board's resume setting is on. */
  resumes_at?: string
}

export const EVENT_TYPES = [
  'phase_start',
  'phase_end',
  'message',
  'tool_call',
  'subagent_start',
  'subagent_stop',
  'approval_requested',
  'approval_answered',
  'checkpoint',
  'error',
  'run_end',
] as const
export type EventType = (typeof EVENT_TYPES)[number]

export const ARTIFACT_KINDS = ['plan', 'verify_report', 'pr', 'title', 'build_report'] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

/** One acceptance criterion as the spec parser reads it and approval freezes it. */
export interface SpecCriterion {
  id: string
  requirements: string[]
  text: string
  /** Only the owner can check it. Absent in a criterion stored before the marker existed. */
  owner?: boolean
}

/** How the owner settles a proposal. `wait` belongs to a later slice and is never offered yet. */
export const PROPOSAL_OUTCOMES = ['file', 'workaround', 'wait', 'dismiss'] as const
export type ProposalOutcome = (typeof PROPOSAL_OUTCOMES)[number]

/** What a mockup run does: propose kits, or draw a round. */
export const MOCKUP_REQUESTS = ['kits', 'draw'] as const
export type MockupRequest = (typeof MOCKUP_REQUESTS)[number]

export const MOCKUP_STATES = ['open', 'kept', 'dismissed', 'filed'] as const
export type MockupState = (typeof MOCKUP_STATES)[number]

/** The kit a mockup is drawn in, or the project's default. */
export type MockupKit =
  | { kind: 'plain' }
  | {
      kind: 'kit'
      name: string
      registry: 'npm' | 'pypi' | 'crates' | null
      source: 'project' | 'linked' | 'suggested'
      version: string | null
      deprecated: 'yes' | 'no' | 'not_reported'
    }
