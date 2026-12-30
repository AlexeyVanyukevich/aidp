export type TaskState =
  | 'backlog'
  | 'spec_draft'
  | 'spec_review'
  | 'ready'
  | 'running'
  | 'needs_approval'
  | 'review'
  | 'done'
  | 'blocked'
  | 'failed'

export interface ProjectView {
  id: string
  key: string
  name: string
  repo_path: string
  /** Whether the board keeps the clone in its home. */
  repo_kept: boolean
  github_repo: string
  base_branch: string
  setup_command: string | null
}
export interface ProjectLink {
  key: string
  name: string
  note: string
}
/** A standing correction the owner keeps for a project's specs. */
export interface Lesson {
  id: string
  text: string
}
/** What the list returns: a project with the projects it links to, ordered by key. */
export interface TestCommand {
  id: string
  name: string
  command: string
  is_default: boolean
}
/** A Claude account the owner named on a local board: never its token. */
export interface ClaudeAccount {
  id: string
  name: string
  token_saved_at: string
  /** The keys of the projects using it. */
  projects: string[]
}
export interface ProjectWithLinks extends ProjectView {
  /** How its Claude Code processes sign in; null while nothing is chosen. */
  claude_signin: 'machine' | 'account' | null
  claude_account: { id: string; name: string } | null
  run_limit: number
  /** Seconds a setup or test command may run. */
  test_timeout_seconds: number
  run_image: string | null
  container_env: string[]
  batch_suggest: BatchSuggest
  /** Whether a GitHub token is saved; the token itself is never sent. */
  has_github_token: boolean
  links: ProjectLink[]
  /** The spec lessons, in the order added. */
  lessons: Lesson[]
  /** Every test command, ordered by lower-case name. */
  test_commands: TestCommand[]
}
/** A platform a task can be specific to. */
export type Platform = 'windows' | 'macos' | 'ubuntu'
export interface TaskCard {
  /** The platforms the task is specific to; empty when it concerns them all. */
  platforms: Platform[]
  id: string
  key: string
  title: string
  state: TaskState
  position: number
  phase: string | null
  attempt: number | null
  models: string[]
  cost_usd: number
  cost_complete: boolean
  pr_url: string | null
  question_waiting: boolean
  /** The cause of a Failed task's latest failure; null in any other state. */
  failure_cause?: FailureCause | null
}
export type StartOutcome = 'written' | 'settings_changed' | 'not_merged' | 'no_pr' | 'unreadable'
/** What became of writing a Start task's commands to its project, with the spec's commands. */
export interface StartResult {
  outcome: StartOutcome
  setup: string | null
  tests: { name: string; command: string; default: boolean }[]
}
/** Whether a project is offered Start the project, and why not. */
export interface StartView {
  state: 'offered' | 'open_task' | 'unknown' | 'no_base' | 'has_code' | 'unpushed_code'
  /** origin's branches, when it has some but not the base. */
  branches: string[]
  /** The key of the Start task that is not done, in `open_task`. */
  task: string | null
  unpushed: { branches: string[]; paths: string[]; more: boolean } | null
}
export interface TaskView {
  /** A task that starts a project from nothing. */
  start: boolean
  /** What became of writing its commands once it was Done; null before. */
  start_result: StartResult | null
  /** The platforms the task is specific to; empty when it concerns them all. */
  platforms: Platform[]
  /** The machine the board runs on; null for one it has no name for. */
  host_os: 'windows' | 'macos' | 'linux' | null
  /** Whether the latest delivery run opened a pull request. */
  has_pull_request: boolean
  /** In Ready with no queued run: approved, waiting for Start run. */
  awaiting_start: boolean
  /** In Ready with a queued run that continues a pull request. */
  continuing_pr: boolean
  id: string
  key: string
  number: number
  title: string
  description_md: string
  state: TaskState
  position: number
  budget_usd: number | null
  /** The project test command the owner chose; null follows the project's default. */
  test_command_id: string | null
  /** What the latest delivery run that started tests with; null when none has. */
  tested_with: string | null
  project: { key: string; name: string; github_repo: string }
  /** The question the card waits on: open, or expired and blocking it; a batch's count. */
  approval: { id: string; kind: ApprovalKind; status: ApprovalStatus; questions: number } | null
  /** Why a Blocked card is blocked; null in any other state. */
  block: Block | null
  /** Why the latest run, a draft, failed; null otherwise. */
  draft_failure: string | null
  /** On a Failed card: why its latest spec or delivery run failed; null in any other state. */
  failure: CardFailure | null
  /** On a Failed card: the run whose accepted plan a Re-run can keep; null when there is none. */
  plan_to_keep: { run: number } | null
  /** The task's latest title run: working, a suggestion to decide, or its failure; else null. */
  title_suggestion: TitleSuggestion | null
  /** The task's latest rephrase run; null before any. */
  rephrase: RephraseView | null
  /** What holds this task's queued spec or delivery run back; null when nothing does. */
  waiting_for: WaitingFor | null
  /** Why its queued work waits for a runner, on a hosted board; absent or null when it does not. */
  runner_wait?: RunnerWait | null
}
/** `email` is null when the work, or the runner, is the viewer's own. */
export type RunnerWait =
  | { reason: 'none_connected'; email: string | null }
  | { reason: 'holder_offline'; email: string | null; name: string }
  | { reason: 'no_starter' }
/** The tasks a queued run waits for, and whether any one of their runs ending lets it go. */
export interface WaitingFor {
  keys: string[]
  one_frees: boolean
}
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
/** Why a Failed card's latest run failed. */
export interface CardFailure {
  cause: FailureCause
  reason: string
  stage: string | null
  phase: string | null
  attempt: number | null
}
/** One failure of a run: the one that ended it (final), or a round or block that went on. */
export interface RunFailureView {
  id: string
  final: boolean
  stage: string | null
  phase: string | null
  phase_id: string | null
  attempt: number | null
  cause: FailureCause
  reason: string
  detail: unknown
  created_at: string
}
export interface RephraseView {
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  /** Why the run failed; null otherwise. */
  failure_reason: string | null
  /** The pending suggestion; stale when the description changed since it was written. */
  suggestion: { body_md: string; stale: boolean } | null
}
export type TitleSuggestion =
  | { status: 'working' }
  | { status: 'ready'; title: string; reason: string }
  | { status: 'failed'; reason: string }
export type ApprovalKind =
  'question' | 'out_of_plan' | 'migration' | 'plan' | 'questions' | 'proposal'
export type ApprovalStatus = 'open' | 'answered' | 'expired' | 'withdrawn'
export type Stage = 'prepare' | 'spec' | 'plan' | 'build' | 'tests' | 'verify' | 'push' | 'pr'
export interface Block {
  cause:
    'runner_lost' | 'step_failed' | 'runner_stopped' | 'approval_expired' | 'refused' | 'cannot_run'
  stage: Stage | null
  /** A `cannot_run` block: what the run could not find. */
  missing?: 'prerequisite' | 'command'
  command?: string
  output?: string
  /** A `step_failed` block on a setup or test command: how the command ended. */
  exit_code?: number | null
  timed_out?: boolean
  /** The limit the command ran under. */
  timeout_seconds?: number
  /** How much of the command's time the machine slept. */
  slept_ms?: number
  /** A `refused` block: something outside the run refused it. */
  refusal?: 'usage_limit' | 'sign_in' | 'billing' | 'api_error' | 'no_result'
  /** A refused sign-in under a Claude account: the account's name. */
  account?: string
  message?: string
  api_status?: number | null
  window?: 'five_hour' | 'seven_day' | null
  resets_at?: string | null
  /** When the board resumes the run by itself; present only with resume after a usage limit on in Settings. */
  resumes_at?: string
}
export interface ApprovalOption {
  id: string
  label: string
  impact?: string
}
export interface ApprovalAnswer {
  option_id?: string
  text?: string
}
/** One question of a batch, numbered by the server. */
export interface BatchQuestion {
  id: string
  question: string
  options: ApprovalOption[]
  recommendation: string | null
  context_md: string | null
}
/** A batch is answered whole: one entry per question. */
export interface BatchAnswer {
  answers: (ApprovalAnswer & { question_id: string })[]
}
export interface ApprovalView {
  id: string
  run_id: string
  phase_id: string | null
  kind: ApprovalKind
  question: string
  options: ApprovalOption[]
  recommendation: string | null
  context_md: string | null
  files: string[] | null
  /** A batch's questions; null for every other kind. */
  questions: BatchQuestion[] | null
  question_count: number
  status: ApprovalStatus
  answer: ApprovalAnswer | BatchAnswer | null
  created_at: string
  answered_at: string | null
}
export type QuestionHelpMode = 'suggest' | 'explain' | 'suggest_all' | 'review_plan'
/** The modes a client asks for: the server alone turns a batch's suggest into suggest_all. */
export type AskedHelpMode = 'suggest' | 'explain'
/** How a project suggests a batch's answers: the whole batch in one help, or one question each. */
export type BatchSuggest = 'whole' | 'one'
export type HelpMode =
  QuestionHelpMode | 'review' | 'restate' | 'recommend' | 'check' | 'code_review'
export type HelpDecision =
  'question' | 'spec_review' | 'stopped_run' | 'mark_done' | 'proposal' | 'pull_request'
export type HelpStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped'
export type StoppedRunAction =
  'resume' | 'allow_files' | 'cancel' | 'rerun_again' | 'rerun_keep' | 'mark_done' | 'redraft'
export type FindingDestination = 'blocker' | 'next_gate' | 'outside'
export type ReviewStep = 'approve' | 'approve_with_note' | 'redraft'
export type NextStep = 'merge' | 'merge_and_file' | 'fix_by_hand' | 'rerun_keep' | 'rerun_again'

/** The shape every review of a gate has: a derived verdict, and findings with a destination. */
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

/** What a helper saved: a suggestion, a plain restatement, or advice on a decision of the card. */
export type HelpResult =
  | { mode: 'suggest'; option_id?: string; text?: string; reasoning: string; unsure: string }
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
  | { mode: 'explain'; asked: string; matters: string; leads_to: string }
  | ({
      mode: 'code_review'
      /** The commit the helper read; null when the board has none. */
      commit: string | null
      /** The files the board skipped by name; absent on a review saved before it recorded them. */
      skipped?: { path: string; skip: 'lockfile' | 'generated' }[]
      next_step: NextStep
      reasoning: string
    } & ReviewShape<
      'bug' | 'breaks' | 'duplicate' | 'fit' | 'test',
      { where: string; matters: string }
    >)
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
  | { mode: 'restate'; changes: string; requirements: string; left_out: string }
  | {
      mode: 'recommend'
      why_stopped: string
      action: StoppedRunAction
      /** The paths of an `allow_files` suggestion. */
      files?: string[]
      reasoning: string
      unsure: string
    }
  | { mode: 'advise'; variant: ProposalOutcome; reasoning: string; unsure: string }
  | {
      mode: 'check'
      checked_against: 'approved_spec' | 'latest_spec' | 'description'
      produced: string
      unfinished: { where?: string; text: string }[]
      unsure: string
    }
/** What a decision help recorded when it was created. */
export interface HelpSubject {
  spec_version?: number
  run_id?: string
  task_state?: TaskState
  block?: string | null
  delivery_run_id?: string | null
  proposal_id?: string
  pr_run_id?: string
}
export interface HelpView {
  id: string
  /** Set exactly for a question help. */
  approval_id: string | null
  decision: HelpDecision
  subject: HelpSubject | null
  /** The question of a batch; null for a single request. */
  question_index: number | null
  /** A proposal's help has the mode `advise`, which only its result type names. */
  mode: HelpMode
  status: HelpStatus
  result: HelpResult | null
  reason: string | null
  created_at: string
}
export interface OpenApproval extends ApprovalView {
  task_id: string
  task_key: string
  project_key: string
}
export interface LintFinding {
  code: string
  id?: string
  section?: string
  text?: string
}
export interface SpecView {
  id: string
  version: number
  body_md: string
  status: 'draft' | 'approved' | 'superseded'
  approved_at: string | null
  /** The owner's note for the planner, given when this version was approved. */
  approval_note: string | null
  lint: {
    requirements: string[]
    criteria: { id: string; requirements: string[]; text: string }[]
    open_questions: string[]
    findings: LintFinding[]
    approvable: boolean
  }
}
export interface PhaseView {
  id: string
  name: string
  attempt: number
  agent: string
  model: string
  status: string
  summary_md: string | null
  started_at: string
  ended_at: string | null
  interrupted: boolean
}
export interface ArtifactView {
  id: string
  kind: 'plan' | 'verify_report' | 'pr' | 'title' | 'build_report'
  phase_id: string | null
  body_md: string
  uri: string | null
  data: unknown
  /** The number of the run a Re-run copied this plan from. */
  copied_from_run: number | null
}
export interface RunView {
  id: string
  number: number
  kind: string
  status: string
  /** A spec run's first draft has none. */
  spec_version: number | null
  current_phase: string | null
  branch: string | null
  pr_number: number | null
  pr_url: string | null
  failure_reason: string | null
  fix_loops: number
  /** For a help run, its help's status. */
  help_status?: HelpStatus | null
  created_at: string
  started_at: string | null
  ended_at: string | null
  phases: PhaseView[]
  artifacts: ArtifactView[]
  /** The run's failures in the order they were made; empty for a run that ended before the table. */
  failures?: RunFailureView[]
}
export interface Usage {
  input: number
  output: number
  cache_read: number
  cache_write: number
}
export interface EventView {
  id: string
  phase_id: string | null
  ts: string
  type: string
  agent: string | null
  model: string | null
  tool: string | null
  target: string | null
  status: string | null
  duration_ms: number | null
  usage: Usage
  payload: Record<string, unknown>
}
export interface CostUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
export interface CostLine {
  usage: CostUsage
  usd: number
}
export interface CostSummary {
  totals: CostLine
  byPhase: (CostLine & {
    phaseId: string
    name: string
    attempt: number
    reportedUsd: number | null
    drift: number | null
    flagged: boolean
    interrupted: boolean
    cut: boolean
    run: { kind: string; number: number } | null
  })[]
  byAgent: (CostLine & { agent: string })[]
  byModel: (CostLine & { model: string })[]
  cacheHitRatio: number | null
  missingPrices: string[]
}
export interface PlanData {
  summary: string
  confidence: string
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
}
export interface PrFile {
  path: string
  additions: number
  deletions: number
}

/** How the owner settles a proposal. `wait` is never offered in this release. */
export type ProposalOutcome = 'file' | 'workaround' | 'wait' | 'dismiss'

/** One finding or improvement an agent proposed, as `GET /api/tasks/:id/proposals` gives it. */
export interface ProposalView {
  id: string
  run: { kind: 'spec' | 'delivery'; number: number }
  phase: string
  number: number
  project: string
  title: string
  description_md: string
  kind: 'finding' | 'improvement'
  /** The platforms the proposed task is specific to; empty when it concerns them all. */
  platforms: Platform[]
  related: boolean
  bearing_md: string | null
  workaround_md: string | null
  offered: ProposalOutcome[]
  outcome: ProposalOutcome | null
  filed_task: { id: string; key: string; title: string } | null
  created_at: string
  settled_at: string | null
}

export interface AuthUser {
  id: string
  email: string | null
  is_builtin: boolean
  must_change_password: boolean
}
export interface Me {
  user: AuthUser
  mode: 'local' | 'hosted'
}
/** How a hosted board lets a person sign in: the password, or one or both providers. */
export interface Providers {
  password: boolean
  oidc: { name: string } | null
  github: boolean
}
export interface Member {
  user_id: string
  email: string | null
  role: 'owner' | 'member'
}
export interface UserCost {
  user: { id: string; email: string | null } | null
  usd: number
  complete: boolean
  runs: number
}

interface Share {
  count: number
  of: number
  rate: number | null
}
/** What `GET /api/projects/:key/report` answers. */
export interface ProjectReport {
  pullRequestMergeRate: Share & { unknown: number }
  taskDeliveryRate: Share & { unknown: number }
  withoutSendBack: Share
  perTask: {
    sendBacks: number | null
    redrafts: number | null
    planChanges: number | null
    questions: number | null
  }
  timeToMergeMs: number | null
  waiting: {
    requestsMs: number | null
    specGateMs: number | null
    reviewMs: number | null
    totalMs: number | null
  }
  costPerMergedPullRequest: { usd: number | null; complete: boolean }
  totalSpend: { usd: number; complete: boolean }
  failures: { cause: FailureCause; count: number }[]
  cancelled: number
}

/** What a user says of a runner of their own: its name and the projects it serves. */
export interface RunnerInput {
  name: string
  projects: 'all' | string[]
}

export interface RunnerView extends RunnerInput {
  id: string
  connected: boolean
  last_seen_at: string | null
  /** The unfinished runs it holds, which removing it would fail. */
  unfinished_runs: number
  /** Whether its runs may go on an untested Claude Code; absent counts as off. */
  allow_untested?: boolean
}

/** The board-wide settings the owner chooses in the app. */
export interface BoardSettings {
  resume_at_reset: boolean
  context_ceiling_tokens: number
  claude_allow_untested: boolean
  /** On a hosted board, null for a user outside the project. */
  board_project_key: string | null
  board_project_set: boolean
}
