import type {
  BatchSuggest,
  ApprovalAnswer,
  BatchAnswer,
  ApprovalView,
  HelpDecision,
  ProposalOutcome,
  ProposalView,
  HelpMode,
  AskedHelpMode,
  HelpView,
  EventView,
  OpenApproval,
  PrFile,
  ProjectView,
  ProjectWithLinks,
  Lesson,
  Platform,
  RunView,
  BoardSettings,
  ClaudeAccount,
  RunnerInput,
  RunnerView,
  SpecView,
  StartView,
  TestCommand,
  TaskCard,
  TaskView,
  CostSummary,
  Me,
  Providers,
  Member,
  UserCost,
  ProjectReport,
} from './types'

/** One ideas request of a project. */
export interface IdeasRequest {
  id: string
  number: number
  status: RunView['status']
  note: string | null
  /** Why a failed request failed; null otherwise. */
  reason: string | null
  created_at: string
  ended_at: string | null
}

/** An idea is a proposal of an ideas run rather than of a task's run. */
export type IdeaView = Omit<ProposalView, 'run'> & { run: { kind: 'ideas'; number: number } }

export interface IdeasView {
  requests: IdeasRequest[]
  ideas: IdeaView[]
  helps: HelpView[]
}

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

export type MockupState = 'open' | 'kept' | 'dismissed' | 'filed'

/** One mockup run: a kits request or the drawing of a round. */
export interface MockupRun {
  id: string
  number: number
  status: RunView['status']
  request: 'kits' | 'draw'
  note: string | null
  mockup_number: number | null
  round: number | null
  reason: string | null
  created_at: string
  ended_at: string | null
}

export interface KitSuggestion {
  id: string
  name: string
  registry: string | null
  source: 'project' | 'linked' | 'suggested'
  version: string | null
  deprecated: 'yes' | 'no' | 'not_reported'
  deprecation_message: string | null
  reason: string
  adoption_cost: string
  run_number: number
}

export interface MockupListEntry {
  number: number
  title: string
  state: MockupState
  kit: MockupKit | null
  picked_variant_id: string | null
  filed_task: string | null
  latest_round: {
    number: number
    status: string | null
    reason: string | null
    variants: number
  } | null
}

export interface MockupsView {
  kit: MockupKit | null
  requests: MockupRun[]
  suggestions: KitSuggestion[]
  mockups: MockupListEntry[]
  helps: HelpView[]
}

export interface MockupVariant {
  id: string
  label: string
  states: string[]
  kit_gaps: string[]
  approximates: boolean
  characters: number
}

export interface MockupRound {
  id: string
  number: number
  note: string | null
  based_on_variant_id: string | null
  run: { id: string; status: RunView['status']; reason: string | null } | null
  variants: MockupVariant[]
}

export interface MockupDetail {
  id: string
  number: number
  title: string
  brief: string
  state: MockupState
  kit: MockupKit | null
  picked_variant_id: string | null
  filed_task: string | null
  rounds: MockupRound[]
}

/** What the owner chose as the kit of a mockup or of the project. */
export type KitChoice =
  { choice: 'plain' } | { choice: 'auto' } | { choice: 'suggestion'; suggestion_id: string }

/** A variant's page. */
export interface MockupPage {
  html: string
  states: string[]
  kit_gaps: string[]
  approximates: boolean
}

/** A spec version's prototype page, with the labels of its states and the parts the kit lacks. */
export interface PrototypeView {
  html: string
  states: string[]
  kit_gaps: string[]
}

/** A project's three run settings, as the page sends and reads them. */
export interface RunSettings {
  run_limit: number
  run_image: string | null
  container_env: string[]
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

/** Sent on `window` when a call answers 401, so the app shows the sign-in screen. */
export const UNAUTHORIZED = 'board:unauthorized'

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (response.status === 401 && !path.startsWith('/api/auth/')) {
    // The session is gone (or never was): the gate asks who the user is again.
    window.dispatchEvent(new Event(UNAUTHORIZED))
  }
  if (!response.ok) {
    const error = (parsed ?? {}) as {
      error?: string
      message?: string
      details?: Record<string, unknown>
    }
    throw new ApiError(
      response.status,
      error.error ?? (response.status === 502 ? 'bad_gateway' : 'http_error'),
      error.message ?? text,
      error.details,
    )
  }
  return parsed as T
}

export interface Invitation {
  id: string
  email: string
  expires_at: string
}

/** The token is in this answer once; it is never stored by the board in the clear. */
export interface CreatedInvitation extends Invitation {
  token: string
}

export const api = {
  me: () => request<Me>('GET', '/api/auth/me'),
  signIn: (email: string, password: string) =>
    request<Me>('POST', '/api/auth/sign-in', { email, password }),
  providers: () => request<Providers>('GET', '/api/auth/providers'),
  startProvider: (provider: 'oidc' | 'github', invitation?: string) =>
    request<{ url: string }>(
      'POST',
      `/api/auth/${provider}/start`,
      invitation === undefined ? {} : { invitation },
    ),
  signOut: () => request<void>('POST', '/api/auth/sign-out'),
  changePassword: (current: string, next: string) =>
    request<void>('POST', '/api/auth/password', { current, next }),
  invitations: (key: string) => request<Invitation[]>('GET', `/api/projects/${key}/invitations`),
  createInvitation: (key: string, email: string) =>
    request<CreatedInvitation>('POST', `/api/projects/${key}/invitations`, { email }),
  revokeInvitation: (key: string, id: string) =>
    request<void>('DELETE', `/api/projects/${key}/invitations/${id}`),
  acceptInvitation: (token: string, password: string) =>
    request<Me>('POST', '/api/auth/invitation/accept', { token, password }),
  members: (key: string) => request<Member[]>('GET', `/api/projects/${key}/members`),
  addMember: (key: string, email: string) =>
    request<Member>('POST', `/api/projects/${key}/members`, { email }),
  /** How many runs removing the member would end. */
  unfinishedRuns: (key: string, userId: string) =>
    request<{ unfinished_runs: number }>(
      'GET',
      `/api/projects/${key}/members/${userId}/unfinished-runs`,
    ),
  removeMember: (key: string, userId: string) =>
    request<void>('DELETE', `/api/projects/${key}/members/${userId}`),
  costsByUser: (key: string) => request<UserCost[]>('GET', `/api/projects/${key}/costs/by-user`),
  report: (key: string, range: { from?: string; to?: string }) => {
    const query = new URLSearchParams(range).toString()
    return request<ProjectReport>(
      'GET',
      `/api/projects/${key}/report${query === '' ? '' : `?${query}`}`,
    )
  },
  runners: () => request<RunnerView[]>('GET', '/api/runners'),
  /** Answers the key this once. */
  addRunner: (input: RunnerInput) =>
    request<{ runner: RunnerView; key: string }>('POST', '/api/runners', input),
  updateRunner: (id: string, input: RunnerInput) =>
    request<RunnerView>('PATCH', `/api/runners/${id}`, input),
  setRunnerAllowUntested: (id: string, allow_untested: boolean) =>
    request<RunnerView>('PATCH', `/api/runners/${id}`, { allow_untested }),
  boardSettings: () => request<BoardSettings>('GET', '/api/settings'),
  saveBoardSettings: (changes: Partial<BoardSettings>) =>
    request<BoardSettings>('PATCH', '/api/settings', changes),
  setTestTimeout: (key: string, test_timeout_seconds: number) =>
    request<ProjectView>('PATCH', `/api/projects/${key}`, { test_timeout_seconds }),
  removeRunner: (id: string) => request<void>('DELETE', `/api/runners/${id}`),
  projects: () => request<ProjectWithLinks[]>('GET', '/api/projects'),
  createProject: (
    input: Omit<ProjectView, 'id' | 'repo_path' | 'repo_kept'> & { repo_path?: string },
  ) => request<ProjectView>('POST', '/api/projects', input),
  setSetupCommand: (key: string, setup_command: string | null) =>
    request<ProjectView>('PATCH', `/api/projects/${key}`, { setup_command }),
  setRepoPath: (key: string, repo_path: string | null) =>
    request<ProjectView>('PATCH', `/api/projects/${key}`, { repo_path }),
  setBatchSuggest: (key: string, batch_suggest: BatchSuggest) =>
    request<ProjectView>('PATCH', `/api/projects/${key}`, { batch_suggest }),
  setRunSettings: (key: string, settings: RunSettings) =>
    request<ProjectView & RunSettings>('PATCH', `/api/projects/${key}`, settings),
  claudeAccounts: () => request<ClaudeAccount[]>('GET', '/api/claude-accounts'),
  addClaudeAccount: (name: string, token: string) =>
    request<ClaudeAccount>('POST', '/api/claude-accounts', { name, token }),
  replaceClaudeToken: (id: string, token: string) =>
    request<void>('PUT', `/api/claude-accounts/${id}/token`, { token }),
  removeClaudeAccount: (id: string) => request<void>('DELETE', `/api/claude-accounts/${id}`),
  setClaudeSignIn: (
    key: string,
    choice: { claude_signin: 'machine' } | { claude_signin: 'account'; claude_account_id: string },
  ) => request<ProjectWithLinks>('PATCH', `/api/projects/${key}`, choice),
  saveGithubToken: (key: string, token: string) =>
    request<void>('PUT', `/api/projects/${key}/github-token`, { token }),
  removeGithubToken: (key: string) => request<void>('DELETE', `/api/projects/${key}/github-token`),
  /** Without `pull_request`, finds the open pull request of the run's branch. */
  attachPullRequest: (id: string, pull_request?: number | string) =>
    request<{ number: number; url: string }>(
      'POST',
      `/api/tasks/${id}/actions/attach-pull-request`,
      pull_request === undefined ? undefined : { pull_request },
    ),
  testCommands: (key: string) =>
    request<TestCommand[]>('GET', `/api/projects/${key}/test-commands`),
  addTestCommand: (key: string, input: { name: string; command: string }) =>
    request<TestCommand>('POST', `/api/projects/${key}/test-commands`, input),
  updateTestCommand: (
    key: string,
    id: string,
    input: { name?: string; command?: string; is_default?: true },
  ) => request<TestCommand>('PATCH', `/api/projects/${key}/test-commands/${id}`, input),
  removeTestCommand: (key: string, id: string) =>
    request<void>('DELETE', `/api/projects/${key}/test-commands/${id}`),
  addLink: (key: string, input: { target: string; note: string }) =>
    request<{ key: string; target: string; note: string }>(
      'POST',
      `/api/projects/${key}/links`,
      input,
    ),
  removeLink: (key: string, target: string) =>
    request<void>('DELETE', `/api/projects/${key}/links/${target}`),
  addLesson: (key: string, text: string) =>
    request<Lesson>('POST', `/api/projects/${key}/lessons`, { text }),
  updateLesson: (key: string, id: string, text: string) =>
    request<Lesson>('PATCH', `/api/projects/${key}/lessons/${id}`, { text }),
  removeLesson: (key: string, id: string) =>
    request<void>('DELETE', `/api/projects/${key}/lessons/${id}`),
  board: (key: string) =>
    request<{ project: ProjectView; tasks: TaskCard[] }>('GET', `/api/projects/${key}/tasks`),
  createTask: (key: string, input: { title: string; description_md?: string }) =>
    request<TaskView>('POST', `/api/projects/${key}/tasks`, input),
  startState: (key: string) => request<StartView>('GET', `/api/projects/${key}/start`),
  startProject: (key: string, description_md: string) =>
    request<TaskView>('POST', `/api/projects/${key}/start`, { description_md }),
  reorderTasks: (key: string) =>
    request<{ reordered: number }>('POST', `/api/projects/${key}/tasks/reorder`),
  task: (id: string) => request<TaskView>('GET', `/api/tasks/${id}`),
  patchTask: (
    id: string,
    patch: {
      title?: string
      description_md?: string
      position?: number
      state?: 'done'
      test_command_id?: string | null
      platforms?: Platform[]
    },
  ) => request<TaskView>('PATCH', `/api/tasks/${id}`, patch),
  action: (
    id: string,
    action:
      | 'cancel'
      | 'resume'
      | 'draft-spec'
      | 'rephrase-title'
      | 'stop-title'
      | 'discard-title'
      | 'rephrase'
      | 'cancel-rephrase',
  ) => request<TaskView>('POST', `/api/tasks/${id}/actions/${action}`),
  /** Allow files: paths the run may change, while it is blocked at the tests stage. */
  allowFiles: (id: string, files: string[]) =>
    request<TaskView>('POST', `/api/tasks/${id}/actions/allow-files`, { files }),
  /** Applies the suggested title, as the owner edited it. */
  acceptTitle: (id: string, title: string) =>
    request<TaskView>('POST', `/api/tasks/${id}/actions/accept-title`, { title }),
  /** Applies the suggested description, as the owner edited it. */
  acceptSuggestion: (id: string, description_md: string) =>
    request<TaskView>('POST', `/api/tasks/${id}/suggestion/accept`, { description_md }),
  discardSuggestion: (id: string) =>
    request<TaskView>('POST', `/api/tasks/${id}/suggestion/discard`),
  /** Re-run a Failed card: keep the accepted plan, or plan again. */
  rerun: (id: string, plan: 'keep' | 'again', note?: string) =>
    request<TaskView>('POST', `/api/tasks/${id}/actions/rerun`, {
      plan,
      ...(note === undefined || note.trim() === '' ? {} : { note }),
    }),
  redraft: (id: string, note: string) =>
    request<TaskView>('POST', `/api/tasks/${id}/actions/redraft`, { note }),
  specs: (taskId: string) => request<SpecView[]>('GET', `/api/tasks/${taskId}/specs`),
  /** A version's prototype, or null when it has none. */
  specPrototype: async (specId: string): Promise<PrototypeView | null> => {
    try {
      return await request<PrototypeView>('GET', `/api/specs/${specId}/prototype`)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  },
  saveSpec: (taskId: string, body_md: string) =>
    request<SpecView>('POST', `/api/tasks/${taskId}/specs`, { body_md }),
  /** Approve a version; `queueRun` false approves it and queues no run (`run_id` is then null). */
  approve: (specId: string, note?: string, queueRun?: boolean) =>
    request<{ spec: SpecView; run_id: string | null }>(
      'POST',
      `/api/specs/${specId}/approve`,
      note === undefined && queueRun === undefined
        ? undefined
        : {
            ...(note === undefined ? {} : { note }),
            ...(queueRun === false ? { queue_run: false } : {}),
          },
    ),
  /** Start run: queues the delivery run of an idle Ready card. */
  startRun: (id: string) => request<TaskView>('POST', `/api/tasks/${id}/actions/start-run`),
  runs: (taskId: string) => request<RunView[]>('GET', `/api/tasks/${taskId}/runs`),
  approvals: (taskId: string) => request<ApprovalView[]>('GET', `/api/tasks/${taskId}/approvals`),
  openApprovals: () => request<OpenApproval[]>('GET', '/api/approvals?status=open'),
  answer: (approvalId: string, body: ApprovalAnswer | BatchAnswer) =>
    request<ApprovalView>('POST', `/api/approvals/${approvalId}/answer`, body),
  helps: (taskId: string) => request<HelpView[]>('GET', `/api/tasks/${taskId}/helps`),
  askHelp: (approvalId: string, mode: AskedHelpMode, questionIndex: number | null) =>
    request<HelpView>('POST', `/api/approvals/${approvalId}/helps`, {
      mode,
      ...(questionIndex === null ? {} : { question_index: questionIndex }),
    }),
  /** Review plan: the third help of a plan request. */
  reviewPlan: (approvalId: string) =>
    request<HelpView>('POST', `/api/approvals/${approvalId}/helps`, { mode: 'review_plan' }),
  proposals: (taskId: string) => request<ProposalView[]>('GET', `/api/tasks/${taskId}/proposals`),
  settleProposal: (taskId: string, proposalId: string, variant: ProposalOutcome) =>
    request<ProposalView>('POST', `/api/tasks/${taskId}/proposals/${proposalId}/settle`, {
      variant,
    }),
  ideas: (key: string) => request<IdeasView>('GET', `/api/projects/${key}/ideas`),
  requestIdeas: (key: string, note: string) =>
    request<IdeasRequest>('POST', `/api/projects/${key}/ideas`, note === '' ? {} : { note }),
  settleIdea: (key: string, ideaId: string, variant: ProposalOutcome) =>
    request<IdeaView>('POST', `/api/projects/${key}/ideas/${ideaId}/settle`, { variant }),
  askIdeaHelp: (key: string, ideaId: string) =>
    request<HelpView>('POST', `/api/projects/${key}/ideas/${ideaId}/helps`, { mode: 'advise' }),
  mockups: (key: string) => request<MockupsView>('GET', `/api/projects/${key}/mockups`),
  mockup: (key: string, number: number) =>
    request<MockupDetail>('GET', `/api/projects/${key}/mockups/${number}`),
  mockupPage: (key: string, number: number, variantId: string) =>
    request<MockupPage>('GET', `/api/projects/${key}/mockups/${number}/variants/${variantId}`),
  requestKits: (key: string, note: string) =>
    request<MockupRun>('POST', `/api/projects/${key}/kit-suggestions`, note === '' ? {} : { note }),
  setMockupKit: (key: string, choice: KitChoice) =>
    request<{ kit: MockupKit | null }>('PUT', `/api/projects/${key}/mockup-kit`, choice),
  createMockup: (key: string, brief: string, kit: KitChoice | undefined) =>
    request<{ mockup: { number: number }; run: MockupRun }>(
      'POST',
      `/api/projects/${key}/mockups`,
      kit === undefined ? { brief } : { brief, kit },
    ),
  requestRound: (key: string, number: number, note: string, variantId: string | undefined) =>
    request<unknown>('POST', `/api/projects/${key}/mockups/${number}/rounds`, {
      note,
      ...(variantId === undefined ? {} : { variant_id: variantId }),
    }),
  pickVariant: (key: string, number: number, variantId: string) =>
    request<unknown>('POST', `/api/projects/${key}/mockups/${number}/pick`, {
      variant_id: variantId,
    }),
  settleMockup: (key: string, number: number, outcome: 'keep' | 'dismiss' | 'file') =>
    request<{ number: number; state: MockupState; task: string | null }>(
      'POST',
      `/api/projects/${key}/mockups/${number}/settle`,
      { outcome },
    ),
  askMockupHelp: (key: string, number: number) =>
    request<HelpView>('POST', `/api/projects/${key}/mockups/${number}/helps`, { mode: 'advise' }),
  askKitsHelp: (key: string, runNumber: number) =>
    request<HelpView>('POST', `/api/projects/${key}/kit-suggestions/${runNumber}/helps`, {
      mode: 'advise',
    }),
  askProposalHelp: (taskId: string, proposalId: string) =>
    request<HelpView>('POST', `/api/tasks/${taskId}/helps`, {
      decision: 'proposal',
      mode: 'advise',
      proposal_id: proposalId,
    }),
  askDecisionHelp: (taskId: string, decision: Exclude<HelpDecision, 'question'>, mode: HelpMode) =>
    request<HelpView>('POST', `/api/tasks/${taskId}/helps`, { decision, mode }),
  /** Files the outside finding at `index` of a review as a Backlog task. */
  fileFinding: (taskId: string, helpId: string, index: number) =>
    request<{ key: string; state: string; title: string }>(
      'POST',
      `/api/tasks/${taskId}/helps/${helpId}/findings/${index}/file`,
    ),
  /** Merge on a pull request review whose step is `merge`. */
  mergeReview: (taskId: string, helpId: string) =>
    request<{ state: string }>('POST', `/api/tasks/${taskId}/helps/${helpId}/merge`, {}),
  mergeAndFileReview: (taskId: string, helpId: string) =>
    request<{ filed: string[] }>('POST', `/api/tasks/${taskId}/helps/${helpId}/merge-and-file`, {}),
  /** Closes the pull request, then re-runs with the note the client built. */
  closeAndRerun: (taskId: string, helpId: string, note: string) =>
    request<{ state: string }>('POST', `/api/tasks/${taskId}/helps/${helpId}/close-and-rerun`, {
      note,
    }),
  /** Sends a card in Review back to a builder on the same branch, with the owner's words. */
  sendBack: (taskId: string, note: string, helpId?: string) =>
    request<TaskView>('POST', `/api/tasks/${taskId}/actions/send-back`, {
      note,
      ...(helpId === undefined ? {} : { help_id: helpId }),
    }),
  costs: (taskId: string) => request<CostSummary>('GET', `/api/tasks/${taskId}/costs`),
  /** `files` is null when GitHub did not list them. */
  prFiles: (runId: string) =>
    request<{ files: PrFile[] | null }>('GET', `/api/runs/${runId}/files`),
  async events(runId: string): Promise<EventView[]> {
    const all: EventView[] = []
    let after: string | null = null
    do {
      const query: string = after === null ? '' : `&after=${encodeURIComponent(after)}`
      const page: { events: EventView[]; next: string | null } = await request(
        'GET',
        `/api/runs/${runId}/events?limit=1000${query}`,
      )
      all.push(...page.events)
      after = page.next
    } while (after !== null)
    return all
  },
}
