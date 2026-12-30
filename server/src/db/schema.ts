import type { ColumnType, Generated, GeneratedAlways, JSONColumnType } from 'kysely'
import type { Platform } from '../shared/platforms.js'
import type {
  ApprovalKind,
  ApprovalStatus,
  ArtifactKind,
  RunKind,
  Block,
  Checkpoint,
  EventType,
  HelpDecision,
  BatchSuggest,
  FailureCause,
  HelpMode,
  HelpResult,
  HelpStatus,
  HelpSubject,
  MockupKit,
  MockupRequest,
  MockupState,
  PendingWork,
  PhaseName,
  PhaseStatus,
  ProposalOutcome,
  RunStatus,
  SpecCriterion,
  Stage,
  SuggestionStatus,
  TaskState,
} from '../shared/vocabulary.js'

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>
type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>
/** `numeric` comes back from pg as a string; it is parsed where it is read. */
type Numeric = ColumnType<string, number | string, number | string>

export interface ProjectsTable {
  id: Generated<string>
  key: string
  name: string
  github_repo: string
  /** The project's GitHub token, encrypted; never read into a view. */
  github_token_enc: Generated<string | null>
  base_branch: string
  setup_command: string | null
  batch_suggest: Generated<BatchSuggest>
  /** How many of its spec and delivery runs go at once; above 1 each new run is isolated. */
  run_limit: Generated<number>
  /** The image isolated runs use; null for the board's default. */
  run_image: ColumnType<string | null, string | null | undefined, string | null>
  /** The names of the variables an isolated run's containers get; never values. */
  container_env: ColumnType<string[], string[] | undefined, string[]>
  /** The kit new mockups start from; null when none was chosen. */
  mockup_kit: JSONColumnType<MockupKit | null, string | null | undefined, string | null>
  /** Seconds the project's setup command and each test command may run. */
  test_timeout_seconds: Generated<number>
  /** How its Claude Code processes sign in; null while nothing is chosen. */
  claude_signin: ColumnType<
    'machine' | 'account' | null,
    'machine' | 'account' | null | undefined,
    'machine' | 'account' | null
  >
  /** Set exactly when `claude_signin` is `account`. */
  claude_account_id: ColumnType<string | null, string | null | undefined, string | null>
  next_task_number: Generated<number>
  created_at: Generated<Date>
}

export interface ClaudeAccountsTable {
  id: Generated<string>
  name: string
  /** The token from `claude setup-token`, encrypted; read only by the runner's sign-in route. */
  token_enc: string
  token_saved_at: Generated<Date>
}

export interface ProjectTestCommandsTable {
  id: Generated<string>
  project_id: string
  name: string
  command: string
  is_default: Generated<boolean>
  created_at: Generated<Date>
}

/** A project's setup command and test commands: a spec's `## Project commands`, or settings. */
export interface ProjectCommands {
  setup: string | null
  tests: { name: string; command: string; default: boolean }[]
}

export type StartOutcome = 'written' | 'settings_changed' | 'not_merged' | 'no_pr' | 'unreadable'

/** What became of writing a Start task's commands, with the commands of its spec. */
export interface StartResult extends ProjectCommands {
  outcome: StartOutcome
}

export interface TasksTable {
  id: Generated<string>
  project_id: string
  number: number
  title: string
  description_md: Generated<string>
  state: TaskState
  position: number
  budget_usd: ColumnType<string | null, number | null | undefined, number | null>
  /** The project test command the owner chose; null follows the project's default. */
  test_command_id: ColumnType<string | null, string | null | undefined, string | null>
  /** The platforms the task is specific to; empty when it concerns them all. */
  platforms: ColumnType<Platform[], Platform[] | undefined, Platform[]>
  /** Who made the task; null for one the board made itself. */
  created_by: ColumnType<string | null, string | null | undefined, string | null>
  /** Whether Start the project made the task: its runs follow its spec's commands. */
  start: Generated<boolean>
  /** The mockup this task was filed from; null for any other. */
  mockup_id: ColumnType<string | null, string | null | undefined, string | null>
  /** A Start task's project commands as they were when it was started. */
  start_settings: JSONColumnType<ProjectCommands | null, string | null | undefined, string | null>
  /** What became of writing a Start task's commands to the project; null until decided. */
  start_result: JSONColumnType<StartResult | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  updated_at: Timestamp
}

export interface SpecsTable {
  id: Generated<string>
  task_id: string
  version: number
  body_md: string
  criteria: JSONColumnType<SpecCriterion[] | null, string | null, string | null>
  status: 'draft' | 'approved' | 'superseded'
  approved_at: NullableTimestamp
  /** The spec run that wrote this version; null for one saved by hand. */
  run_id: ColumnType<string | null, string | null | undefined, string | null>
  /** The owner's note for the planner, given when this version was approved. */
  approval_note: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
}

/** A spec version's prototype: one static page, the labels of its states, the parts the kit lacks. */
export interface SpecPrototypesTable {
  spec_id: string
  html: string
  states: JSONColumnType<string[], string, string>
  kit_gaps: JSONColumnType<string[], string, string>
  created_at: Generated<Date>
}

export interface RunsTable {
  id: Generated<string>
  /** Null for an ideas run and a project-level help, which have a project instead. */
  task_id: string | null
  project_id: ColumnType<string | null, string | null | undefined, string | null>
  /** An ideas run's focus note from the owner. */
  ideas_note: ColumnType<string | null, string | null | undefined, string | null>
  /** A mockup run's request: `kits` or `draw`. */
  mockup_request: ColumnType<
    MockupRequest | null,
    MockupRequest | null | undefined,
    MockupRequest | null
  >
  /** A kits run's focus note. */
  mockup_note: ColumnType<string | null, string | null | undefined, string | null>
  /** The round a draw run draws. */
  mockup_round_id: ColumnType<string | null, string | null | undefined, string | null>
  kind: RunKind
  /** Its number among the task's runs of the same kind: "Draft 2", "Run 1". */
  number: number
  /** The approved version a delivery run delivers; the version a spec run redrafts, or null. */
  spec_version: number | null
  /** What the owner asked a redraft to change. */
  note: ColumnType<string | null, string | null | undefined, string | null>
  /** The text tests run with, fixed at the first claim of a delivery run. */
  test_command: ColumnType<string | null, string | null | undefined, string | null>
  status: RunStatus
  current_phase: PhaseName | null
  branch: string | null
  worktree_path: string | null
  pr_number: number | null
  pr_url: string | null
  /** A send-back's: the number of the delivery run it continues. */
  continues_run: ColumnType<number | null, number | null | undefined, number | null>
  fix_loops: Generated<number>
  /** Fixed at the first claim of a spec or delivery run; null until then. */
  isolated: ColumnType<boolean | null, boolean | null | undefined, boolean | null>
  failure_reason: string | null
  runner_id: string | null
  cancel_requested: Generated<boolean>
  created_at: Generated<Date>
  started_at: NullableTimestamp
  ended_at: NullableTimestamp
  last_heartbeat_at: NullableTimestamp
  /** The latest the runner reported; what a resume starts from. */
  checkpoint: JSONColumnType<Checkpoint | null, string | null | undefined, string | null>
  block: JSONColumnType<Block | null, string | null | undefined, string | null>
  pending: ColumnType<PendingWork | null, PendingWork | null | undefined, PendingWork | null>
  resume_message: ColumnType<string | null, string | null | undefined, string | null>
  /** Set while work for this run waits to be claimed; the oldest is claimed first. */
  queued_at: NullableTimestamp
  /** A rephrase run's: the description as it stood when queued. */
  base_md: ColumnType<string | null, string | null | undefined, string | null>
  /** A rephrase run's latest saved suggestion. */
  suggestion_md: ColumnType<string | null, string | null | undefined, string | null>
  suggestion_status: ColumnType<
    SuggestionStatus | null,
    SuggestionStatus | null | undefined,
    SuggestionStatus | null
  >
  suggestion_decided_at: NullableTimestamp
  /** Who asked for the run; null for one the board started with no user's request. */
  started_by: ColumnType<string | null, string | null | undefined, string | null>
}

export interface RunTokensTable {
  id: Generated<string>
  run_id: string
  token_hash: string
  expires_at: Timestamp
  created_at: Generated<Date>
  /** Set on a helper's token: it reaches the helper's tools and nothing else. */
  help_id: ColumnType<string | null, string | null | undefined, string | null>
}

/** A finding is something wrong; an improvement is something that could be better. */
export type ProposalKind = 'finding' | 'improvement'

export interface ProposalsTable {
  id: Generated<string>
  run_id: string
  /** Null for an idea, which hangs off a project's ideas run. */
  phase_id: string | null
  task_id: string | null
  project_id: string
  number: number
  title: string
  description_md: string
  kind: ColumnType<ProposalKind, ProposalKind | undefined, ProposalKind>
  related: boolean
  bearing_md: string | null
  workaround_md: string | null
  platforms: ColumnType<Platform[], Platform[] | undefined, Platform[]>
  approval_id: string | null
  outcome: ColumnType<
    ProposalOutcome | null,
    ProposalOutcome | null | undefined,
    ProposalOutcome | null
  >
  filed_task_id: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  settled_at: NullableTimestamp
}

export interface HelpsTable {
  id: Generated<string>
  run_id: string
  /** Set exactly for a question help. */
  approval_id: string | null
  /** What the help advises on: a waiting question or one of the card's decisions. */
  decision: HelpDecision
  /** What the help is about, recorded when it was created; null for a question help. */
  subject: JSONColumnType<HelpSubject | null, string | null, string | null>
  /** Set when a succeeded help's subject no longer stands. */
  retired_at: NullableTimestamp
  /** The question of a batch; null for a single request. */
  question_index: number | null
  mode: HelpMode
  status: HelpStatus
  result: JSONColumnType<HelpResult | null, string | null, string | null>
  reason: string | null
  phase_id: string | null
  runner_id: string | null
  created_at: Generated<Date>
  started_at: NullableTimestamp
  ended_at: NullableTimestamp
  last_heartbeat_at: NullableTimestamp
}

export interface PhasesTable {
  /** Generated by the runner, so a replayed `phase_start` is recognised. */
  id: string
  run_id: string
  name: PhaseName
  attempt: number
  agent: string
  model: string
  status: PhaseStatus
  session_id: string | null
  summary_md: string | null
  /** Claude Code's own cost per model for this phase: `{ "<model>": <usd> }`. */
  reported_cost: JSONColumnType<Record<string, number> | null, string | null, string | null>
  started_at: Timestamp
  ended_at: NullableTimestamp
  /** A process of this phase was stopped by a signal or lost: its cost is not compared. */
  interrupted: Generated<boolean>
}

export interface EventsTable {
  /** Generated by the runner or the hook: a replay of the same event is a no-op. */
  id: string
  run_id: string
  phase_id: string | null
  ts: Timestamp
  type: EventType
  agent: string | null
  model: string | null
  tool: string | null
  target: string | null
  status: string | null
  duration_ms: number | null
  input: number
  output: number
  cache_read: number
  cache_write: number
  cache_write_5m: Generated<number>
  payload: JSONColumnType<Record<string, unknown>, string, string>
  received_at: Generated<Date>
}

export interface ApprovalRequestsTable {
  id: Generated<string>
  run_id: string
  phase_id: string | null
  kind: ApprovalKind
  question: string
  options: JSONColumnType<unknown[], string, string>
  recommendation: string | null
  context_md: string | null
  status: ApprovalStatus
  answer: ColumnType<unknown, string | null, string | null>
  checkpoint: ColumnType<unknown, string | null, string | null>
  /** The files an `out_of_plan` request asks to change. */
  files: JSONColumnType<string[] | null, string | null | undefined, string | null>
  /** A batch's questions, numbered `q1` … `qn`; null for every other kind. */
  questions: JSONColumnType<unknown[] | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  answered_at: NullableTimestamp
}

export interface ArtifactsTable {
  id: Generated<string>
  run_id: string
  phase_id: string | null
  kind: ArtifactKind
  body_md: string
  uri: string | null
  data: ColumnType<unknown, string | null, string | null>
  /** The number of the run this plan was copied from by a Re-run that keeps the plan. */
  copied_from_run: number | null
  created_at: Generated<Date>
}

export interface PricesTable {
  model: string
  effective_from: ColumnType<Date, string, string>
  input: Numeric
  output: Numeric
  cache_read: Numeric
  cache_write: Numeric
  /** The five-minute rate; `cache_write` is the one-hour rate. */
  cache_write_5m: ColumnType<string, number | string | undefined, number | string>
}

/** A project's repository path on one machine; a machine with no row uses the board's clone. */
export interface ProjectPathsTable {
  project_id: string
  machine_id: string
  repo_path: string
}

export interface ProjectLinksTable {
  project_id: string
  linked_project_id: string
  note: string
  created_at: Generated<Date>
}

export interface ProjectLessonsTable {
  id: Generated<string>
  project_id: string
  /** The order the lessons were added in. */
  seq: GeneratedAlways<string>
  text: string
}

export interface UsersTable {
  id: Generated<string>
  /** Null for the built-in user. */
  email: string | null
  /** Null for the built-in user, which can never sign in. */
  password_hash: string | null
  is_builtin: Generated<boolean>
  must_change_password: Generated<boolean>
  created_at: Generated<Date>
}

export interface SessionsTable {
  id: Generated<string>
  user_id: string
  /** SHA-256 of the session token; the token itself is never stored. */
  token_hash: string
  created_at: Generated<Date>
  expires_at: Timestamp
}

export type MemberRole = 'owner' | 'member'

export interface ProjectMembersTable {
  project_id: string
  user_id: string
  role: MemberRole
  created_at: Generated<Date>
}

export interface InvitationsTable {
  id: Generated<string>
  project_id: string
  email: string
  /** SHA-256 of the link's token; the token itself is never stored. */
  token_hash: string
  invited_by: string
  created_at: Generated<Date>
  expires_at: Timestamp
}

/** A person's sign-in at a provider: `github`, or `oidc:<issuer>`; unique by provider and subject. */
export interface UserIdentitiesTable {
  id: Generated<string>
  user_id: string
  provider: string
  subject: string
  /** The email last seen at the provider; it decides nothing. */
  email: string
  created_at: Generated<Date>
}

/** One failure of a spec or delivery run: the one that ended it (final) or a round that went on. */
export interface RunFailuresTable {
  id: Generated<string>
  run_id: string
  event_id: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  final: boolean
  stage: Stage | null
  phase: PhaseName | null
  attempt: number | null
  phase_id: string | null
  cause: FailureCause
  reason: string
  detail: ColumnType<unknown, string | null | undefined, string | null>
}

/** A pull request's final result, with GitHub's time of it; an open one has no row. */
export interface PullResultsTable {
  project_id: string
  pr_number: number
  result: 'merged' | 'closed'
  at: Timestamp
}

export interface MockupsTable {
  id: Generated<string>
  project_id: string
  number: number
  title: string
  brief: string
  kit: JSONColumnType<MockupKit | null, string | null | undefined, string | null>
  state: Generated<MockupState>
  picked_variant_id: ColumnType<string | null, string | null | undefined, string | null>
  filed_task_id: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface MockupRoundsTable {
  id: Generated<string>
  mockup_id: string
  number: number
  note: string | null
  based_on_variant_id: string | null
  run_id: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
}

export interface MockupVariantsTable {
  id: Generated<string>
  round_id: string
  position: number
  label: string
  html: string
  states: JSONColumnType<string[], string, string>
  kit_gaps: JSONColumnType<string[], string, string>
  approximates: boolean
  created_at: Generated<Date>
}

export interface KitSuggestionsTable {
  id: Generated<string>
  run_id: string
  position: number
  name: string
  registry: string | null
  source: 'project' | 'linked' | 'suggested'
  version: string | null
  deprecated: 'yes' | 'no' | 'not_reported'
  deprecation_message: string | null
  reason: string
  adoption_cost: string
}

/** A user's own machine on a hosted board; a removed one keeps its row. */
export interface RunnersTable {
  id: Generated<string>
  owner_id: string
  name: string
  /** SHA-256 of the key; the key itself is never stored. */
  key_hash: string
  /** Whether it serves every project of its owner; otherwise those in `runner_projects`. */
  all_projects: boolean
  /** Whether runs on this runner may use a Claude Code newer than the tested series. */
  allow_untested: Generated<boolean>
  created_at: Generated<Date>
  last_seen_at: NullableTimestamp
  removed_at: NullableTimestamp
}

/** The board-wide settings the owner chooses in the app: one row. */
export interface BoardSettingsTable {
  id: Generated<boolean>
  resume_at_reset: Generated<boolean>
  context_ceiling_tokens: Generated<number>
  board_project_key: string | null
  claude_allow_untested: Generated<boolean>
}

export interface RunnerProjectsTable {
  runner_id: string
  project_id: string
}

/** When a local board last heard from a runner, by the name the runner gives itself. */
export interface RunnerSightingsTable {
  runner_id: string
  last_seen_at: Date
}

export interface Database {
  mockups: MockupsTable
  mockup_rounds: MockupRoundsTable
  mockup_variants: MockupVariantsTable
  kit_suggestions: KitSuggestionsTable
  users: UsersTable
  sessions: SessionsTable
  project_members: ProjectMembersTable
  invitations: InvitationsTable
  user_identities: UserIdentitiesTable
  projects: ProjectsTable
  claude_accounts: ClaudeAccountsTable
  project_links: ProjectLinksTable
  project_lessons: ProjectLessonsTable
  project_paths: ProjectPathsTable
  project_test_commands: ProjectTestCommandsTable
  tasks: TasksTable
  specs: SpecsTable
  spec_prototypes: SpecPrototypesTable
  runs: RunsTable
  run_tokens: RunTokensTable
  helps: HelpsTable
  proposals: ProposalsTable
  phases: PhasesTable
  events: EventsTable
  approval_requests: ApprovalRequestsTable
  artifacts: ArtifactsTable
  run_failures: RunFailuresTable
  prices: PricesTable
  pull_results: PullResultsTable
  runners: RunnersTable
  board_settings: BoardSettingsTable
  runner_projects: RunnerProjectsTable
  runner_sightings: RunnerSightingsTable
}
