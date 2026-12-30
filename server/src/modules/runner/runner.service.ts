import { chosenCommand, startCommands } from './chosen-command.js'
import { filedMockup } from '../mockups/mockup.repository.js'
import { SpecRepository } from '../specs/spec.repository.js'
import { claimPaths, lessonsOf } from '../projects/project.repository.js'
import { parseProjectCommands } from '../specs/project-commands.js'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../db/schema.js'
import type { MockupKit } from '../../shared/vocabulary.js'
import type { Bus } from '../../shared/bus.js'
import {
  publish,
  publishIdeasUpdatedForRun,
  publishMockupsUpdatedForRun,
  publishSlotChange,
} from '../../shared/bus.js'
import { ConflictError, UnauthorizedError, ValidationError } from '../../shared/errors.js'
import { hashToken, newToken } from '../../shared/tokens.js'
import {
  type Block,
  type Checkpoint,
  type RunKind,
  type SpecCriterion,
  type TaskState,
} from '../../shared/vocabulary.js'
import { allowedFiles, approvedMigrations, type Answer } from '../approvals/approval-rules.js'
import { openApproval } from '../approvals/approval.service.js'
import { planAnswers, planNote, previousPlans } from '../tasks/plan-history.js'
import { loadBuildAnswers, loadPlanHistory } from '../tasks/plan-history.queries.js'
import { claimableRun, localRun, lockClaimant } from '../runners/eligibility.js'
import { REMOVAL_CAUSES } from '../runners/endings.js'
import { moveFacts, moveTask } from '../tasks/task.moves.js'
import {
  endRunWithFailure,
  insertRunFailure,
  plainFailure,
  type FailureRecord,
} from '../runs/run-failure.repository.js'
import { effectOf, type Effect } from './event-effects.js'
import type { RunnerEvent } from './runner.schemas.js'

export interface RunWork {
  id: string
  number: number
  kind: RunKind
  /** Present, and true, for a run of a Start task. */
  start?: true
  /** A delivery run's approved version; a spec run's version it redrafts, or null. */
  spec_version: number | null
  /** What the owner asked a redraft to change. */
  note: string | null
  /** A spec run's: the project's spec lessons as they stand at claim; absent when it has none. */
  lessons?: string[]
  /**
   * A spec run queued from Failed: the task's newest delivery run and why it failed; else null.
   * Such a run's base version is approved.
   */
  failed_run: { run: number; reason: string } | null
  /** A rephrase run's: the description as it stood when the run was queued. */
  base_md: string | null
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
    /** The owner's note for the planner, given at the spec gate; null when none. */
    approval_note: string | null
    /** The version's prototype page; null when it has none. */
    prototype: { html: string; states: string[]; kit_gaps: string[] } | null
  } | null
  /** The design the task was filed from, for a spec run; null for any other run. */
  mockup: {
    number: number
    kit: MockupKit | null
    approximates: boolean
    note: string | null
    variant: { label: string; html: string; states: string[]; kit_gaps: string[] }
  } | null
  project: {
    key: string
    /** This machine's path; null with no row, and the runner then makes its own clone. */
    repo_path: string | null
    /** The board keeps this clone: the runner makes it again when its folder is gone. */
    repo_kept: boolean
    github_repo: string
    base_branch: string
    /**
     * A delivery run's value is the run's own fixed text, set at its first claim and unchanged
     * by later choices, edits or default changes; a spec run's is read at claim.
     */
    test_command: string
    setup_command: string | null
    /** Seconds the setup command and the test command may each run. */
    test_timeout_seconds: number
  }
  /** The projects this one links to, ordered by key: the runner makes read-only checkouts. */
  links: {
    key: string
    name: string
    note: string
    repo_path: string | null
    repo_kept: boolean
    github_repo: string
    base_branch: string
  }[]
  /**
   * A delivery run's earlier plans for a planner starting again: the newest on this spec
   * version, and the newest accepted one when that was not, then each earlier plan a worded
   * answer refers to (`referenced`). Empty for a run holding a copied plan. Each carries its
   * revision within its run; answers count on every spec version.
   */
  previous_plans: {
    run: number
    spec_version: number
    accepted: boolean
    body_md: string
    revision?: number
    referenced?: boolean
  }[]
  /**
   * The owner's words at plan gates, each with the revision of the plan it was written against
   * (null when none matches), given on every spec version.
   */
  plan_answers: {
    run: number
    spec_version: number
    approved: boolean
    text: string
    revision?: number | null
  }[]
  /** The owner's Build-time answers of every spec version; never plan-gate answers. */
  build_answers?: {
    run: number
    spec_version: number
    kind: string
    decision: string
    request: string
    text: string
  }[]
  /**
   * A spec or delivery run carried in a clone and a container of its own, with the project's
   * current image and variable names; null for every other run.
   */
  isolation: { run_image: string | null; container_env: string[] } | null
  /** The owner’s note on the plan this run builds from, given with Approve plan; else null. */
  plan_note: string | null
  /** The plan a Re-run copied into this run; the run starts no planner. */
  kept_plan: { artifact_id: string; from_run: number } | null
  /** The name the run's branch has on origin when the usual one was taken; null when none. */
  remote_branch: string | null
  /** A send-back's: the run it continues, and the branch and pull request it works on. */
  continues: {
    run: number
    branch: string
    pr_number: number
    pr_url: string | null
    /** The runs whose work is on the branch, nearest first: the continued run and its chain. */
    chain: { id: string; number: number }[]
  } | null
}

/** What a claim hands the runner (spec §6): a run to start, to resume, or to clean up after. */
export type Work =
  | {
      kind: 'start'
      run: RunWork
      /** A continuing run's: what the runs it continues were allowed. */
      allowed_files?: string[]
      approved_migrations?: { path: string; content: string }[]
    }
  | {
      kind: 'resume'
      run: RunWork
      checkpoint: Checkpoint
      message: string | null
      allowed_files: string[]
      approved_migrations: { path: string; content: string }[]
    }
  | {
      kind: 'cleanup'
      run: {
        id: string
        repo_path: string | null
        worktree_path: string | null
        isolated: boolean
        project_key: string
      }
    }

/** The card states a run may start from: a title or rephrase run starts beside any of its two. */
const START_STATES: Record<RunKind, readonly TaskState[]> = {
  spec: ['spec_draft'],
  delivery: ['ready'],
  title: ['backlog', 'spec_review'],
  rephrase: ['backlog', 'spec_review'],
  // A help run is never claimed as a run; its help is claimed on the help lane.
  help: [],
  // An ideas run belongs to a project and is claimed on its own routes, never by the main claim.
  ideas: [],
  // A mockup run belongs to a project and is claimed on its own routes, as an ideas run is.
  mockup: [],
}

/**
 * What a claim naming no kinds takes: the main lane's. A title run goes only to a claim that
 * asks for it, so a daemon from before the title lane never carries one out as a delivery.
 */
const UNNAMED_KINDS: readonly RunKind[] = ['spec', 'delivery']

/** How long after a limit resets the board resumes the run. */
export const RESUME_AFTER_RESET_MS = 60_000
const TOKEN_LIFETIME_MS = 12 * 3600_000
const RETIRE_GRACE_MS = 5 * 60_000

export class RunnerService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly bus: Bus,
    private readonly clock: () => Date,
    /** The machine the server answers for: a claim names its paths. */
    private readonly machineId: string,
  ) {}

  /**
   * A refused block's `resumes_at`: 60 s after the limit's reset, and only when that reset is
   * still ahead — a run refused again with a reset already past would otherwise be resumed on
   * every tick.
   */
  private async withResumeTime(trx: Kysely<Database>, block: Block): Promise<Block> {
    // The board's setting is read now, so a change applies to the next block without a restart.
    if (block.cause !== 'refused' || block.resets_at == null) return block
    const settings = await trx
      .selectFrom('board_settings')
      .select('resume_at_reset')
      .executeTakeFirst()
    if (settings?.resume_at_reset !== true) return block
    if (block.cause !== 'refused' || block.resets_at == null) return block
    const resets = Date.parse(block.resets_at)
    if (resets <= this.clock().getTime()) return block
    return { ...block, resumes_at: new Date(resets + RESUME_AFTER_RESET_MS).toISOString() }
  }

  async claim(
    runnerId: string,
    waitMs: number,
    kinds: readonly RunKind[] = UNNAMED_KINDS,
    /** A hosted board's: `runnerId` is a registered runner, handed only what it may take. */
    registered = false,
  ): Promise<Work | null> {
    // Subscribed before the first attempt, so a message sent between it and the wait is kept.
    let woken = false
    let wake: (() => void) | undefined
    const unsubscribe = this.bus.subscribe((message) => {
      if (message.topic !== 'run.queued') return
      woken = true
      wake?.()
    })
    try {
      const first = await this.tryClaim(runnerId, kinds, registered)
      if (first !== null || waitMs === 0) return first
      if (!woken) {
        let timer: NodeJS.Timeout | undefined
        await new Promise<void>((done) => {
          wake = done
          timer = setTimeout(done, waitMs)
        })
        clearTimeout(timer)
      }
      return await this.tryClaim(runnerId, kinds, registered)
    } finally {
      unsubscribe()
    }
  }

  /**
   * Takes the oldest queued work of the kinds asked for. A start whose card has moved on — out
   * of Ready for a delivery run, out of Spec draft for a spec run, out of Backlog and Spec review
   * for a title run — is skipped, and cancelled, rather than handed over.
   *
   * A spec or delivery start or resume is taken only when fewer than the project's `run_limit`
   * of its spec and delivery runs are `running` and, for a run that is not isolated, no other
   * run that is not isolated is: the select leaves such a run out, so a held-back run is never
   * picked. A run never claimed counts as isolated when the limit is above 1, which the claim
   * then stores. Once picked, the claim takes the project's advisory lock and checks again: a
   * claim that held it before may have taken a run since. The key is a hash of the project id,
   * so a collision only makes two projects' claims wait on each other. No `projects` row is
   * locked.
   */
  private async tryClaim(
    runnerId: string,
    kinds: readonly RunKind[],
    registered: boolean,
  ): Promise<Work | null> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const outcome = await this.db.transaction().execute(async (trx) => {
        const claimant = registered ? await lockClaimant(trx, runnerId) : undefined
        if (claimant === null) return 'none' as const
        const run = await trx
          .selectFrom('runs')
          .select(['id', 'task_id', 'kind', 'pending', 'resume_message', 'isolated'])
          .where(claimant === undefined ? localRun(runnerId) : claimableRun(claimant))
          .where('queued_at', 'is not', null)
          // A run with no task (an ideas run) is claimed on its own routes, never here.
          .where('task_id', 'is not', null)
          .where(
            'kind',
            'in',
            kinds.filter((kind) => kind !== 'ideas' && kind !== 'help' && kind !== 'mockup'),
          )
          .where(
            sql<boolean>`(
            runs.pending = 'cleanup' or runs.kind not in ('spec', 'delivery') or exists (
              select 1 from tasks as own_task
              join projects as own_project on own_project.id = own_task.project_id
              where own_task.id = runs.task_id
                and (
                  select count(*) from runs as active
                  join tasks as active_task on active_task.id = active.task_id
                  where active_task.project_id = own_project.id
                    and active.status = 'running' and active.kind in ('spec', 'delivery')
                ) < own_project.run_limit
                and (coalesce(runs.isolated, own_project.run_limit > 1) or not exists (
                  select 1 from runs as active
                  join tasks as active_task on active_task.id = active.task_id
                  where active_task.project_id = own_project.id
                    and active.status = 'running' and active.kind in ('spec', 'delivery')
                    and active.isolated is not true
                ))
            ))`,
          )
          .orderBy('queued_at')
          .orderBy('created_at')
          .limit(1)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst()
        if (run === undefined || run.task_id === null) return 'none' as const
        const taskId = run.task_id
        const now = this.clock()

        if (run.pending === 'cleanup') {
          await trx
            .updateTable('runs')
            .set({ pending: null, queued_at: null })
            .where('id', '=', run.id)
            .execute()
          const row = await trx
            .selectFrom('runs')
            .innerJoin('tasks', 'tasks.id', 'runs.task_id')
            .innerJoin('projects', 'projects.id', 'tasks.project_id')
            .select(['runs.worktree_path', 'runs.isolated', 'projects.key as project_key'])
            .where('runs.id', '=', run.id)
            .executeTakeFirstOrThrow()
          const own = await claimPaths(trx, this.machineId, [row.project_key])
          return {
            kind: 'cleanup' as const,
            run: {
              id: run.id,
              repo_path: own(row.project_key).repo_path,
              ...row,
              isolated: row.isolated === true,
            },
          }
        }

        const holdsProject = run.kind === 'spec' || run.kind === 'delivery'
        let isolated: boolean | null = null
        if (holdsProject) {
          const owner = await trx
            .selectFrom('tasks')
            .select('project_id')
            .where('id', '=', taskId)
            .executeTakeFirstOrThrow()
          await sql`select pg_advisory_xact_lock(hashtextextended(${owner.project_id}::text, 0))`.execute(
            trx,
          )
          const { run_limit: limit } = await trx
            .selectFrom('projects')
            .select('run_limit')
            .where('id', '=', owner.project_id)
            .executeTakeFirstOrThrow()
          const active = await trx
            .selectFrom('runs')
            .innerJoin('tasks', 'tasks.id', 'runs.task_id')
            .select('runs.isolated')
            .where('tasks.project_id', '=', owner.project_id)
            .where('runs.status', '=', 'running')
            .where('runs.kind', 'in', ['spec', 'delivery'])
            .execute()
          isolated = run.isolated ?? limit > 1
          if (active.length >= limit) return 'skipped' as const
          if (!isolated && active.some((other) => other.isolated !== true))
            return 'skipped' as const
        }

        const claimedRun = {
          status: 'running' as const,
          runner_id: runnerId,
          last_heartbeat_at: now,
          pending: null,
          queued_at: null,
          ...(isolated === null ? {} : { isolated }),
        }
        if (run.pending === 'resume') {
          // The answer or the Resume already moved the card to Running.
          await trx.updateTable('runs').set(claimedRun).where('id', '=', run.id).execute()
          await publishSlotChange(trx, taskId, { wake: null })
          return {
            kind: 'resume' as const,
            run: await this.work(trx, run.id),
            checkpoint: await this.checkpointFor(trx, run.id),
            message: run.resume_message,
            ...(await this.inheritedFor(trx, run.id)),
          }
        }

        const task = await trx
          .selectFrom('tasks')
          .select('state')
          .where('id', '=', taskId)
          .forUpdate()
          .executeTakeFirstOrThrow()
        // A draft's card is already in Spec draft: claiming it moves nothing (slice 3 spec, §4).
        if (!START_STATES[run.kind].includes(task.state)) {
          await trx
            .updateTable('runs')
            .set({ status: 'cancelled', ended_at: now, queued_at: null })
            .where('id', '=', run.id)
            .execute()
          return 'skipped' as const
        }
        if (run.kind === 'delivery') await moveTask(trx, taskId, 'claim')
        // Fixed at the first claim: a later choice, edit or default change does not reach it.
        const fixed =
          run.kind === 'delivery' ? { test_command: await chosenCommand(trx, taskId) } : {}
        await trx
          .updateTable('runs')
          .set({ ...claimedRun, ...fixed, started_at: now })
          .where('id', '=', run.id)
          .execute()
        await publishSlotChange(trx, taskId, { wake: null })
        const work = await this.work(trx, run.id)
        if (work.continues === null) return { kind: 'start' as const, run: work }
        return { kind: 'start' as const, run: work, ...(await this.inheritedFor(trx, run.id)) }
      })
      if (outcome === 'none') return null
      if (outcome !== 'skipped') return outcome
    }
    return null
  }

  /**
   * The checkpoint the runner last sent. A run paused before its runner sent any — a slice 1
   * runner — gets one derived from its records: the latest phase, its session, and the plan.
   */
  private async checkpointFor(trx: Transaction<Database>, runId: string): Promise<Checkpoint> {
    const run = await trx
      .selectFrom('runs')
      .select(['checkpoint', 'current_phase'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    if (run.checkpoint !== null) return run.checkpoint
    const phase = await trx
      .selectFrom('phases')
      .select(['id', 'name', 'attempt', 'session_id'])
      .where('run_id', '=', runId)
      .where('name', '!=', 'help')
      .orderBy('started_at', 'desc')
      .executeTakeFirst()
    const plan = await trx
      .selectFrom('artifacts')
      .select('id')
      .where('run_id', '=', runId)
      .where('kind', '=', 'plan')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const stage = phase?.name ?? run.current_phase
    return {
      stage: stage === 'plan' || stage === 'build' || stage === 'verify' ? stage : 'prepare',
      attempt: phase?.attempt ?? 1,
      phase_id: phase?.id ?? null,
      session:
        phase?.session_id == null ? null : { id: phase.session_id, baseline: {}, reported: {} },
      head: null,
      plan_artifact_id: plan?.id ?? null,
      failing_report_id: null,
    }
  }

  /** The run and each run it continues, through the chain, newest first. */
  private async chainOf(
    trx: Transaction<Database>,
    runId: string,
  ): Promise<{ id: string; number: number }[]> {
    const first = await trx
      .selectFrom('runs')
      .select(['task_id'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    const runs = await trx
      .selectFrom('runs')
      .select(['id', 'number', 'continues_run'])
      .where('task_id', '=', first.task_id)
      .where('kind', '=', 'delivery')
      .execute()
    const chain: { id: string; number: number }[] = []
    let current = runs.find((run) => run.id === runId)
    while (current !== undefined && !chain.some((link) => link.id === current?.id)) {
      chain.push({ id: current.id, number: current.number })
      const next: number | null = current.continues_run
      current = next === null ? undefined : runs.find((run) => run.number === next)
    }
    return chain
  }

  /**
   * What a run's Build may change: its own lists, and for a continuing run those of every run
   * it continues, through the chain.
   */
  private async inheritedFor(
    trx: Transaction<Database>,
    runId: string,
  ): Promise<{
    allowed_files: string[]
    approved_migrations: { path: string; content: string }[]
  }> {
    const files = new Set<string>()
    const migrations = new Map<string, { path: string; content: string }>()
    for (const { id } of (await this.chainOf(trx, runId)).reverse()) {
      for (const file of await this.allowedFilesFor(trx, id)) files.add(file)
      for (const migration of await this.approvedMigrationsFor(trx, id))
        migrations.set(migration.path, migration)
    }
    return { allowed_files: [...files], approved_migrations: [...migrations.values()] }
  }

  /** The latest plan's files, and every file an answered out-of-plan request allowed. */
  private async allowedFilesFor(trx: Transaction<Database>, runId: string): Promise<string[]> {
    const plan = await trx
      .selectFrom('artifacts')
      .select('data')
      .where('run_id', '=', runId)
      .where('kind', '=', 'plan')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const steps = ((plan?.data ?? {}) as { steps?: { files?: string[] }[] }).steps ?? []
    const answered = await trx
      .selectFrom('approval_requests')
      .select(['kind', 'files', 'answer'])
      .where('run_id', '=', runId)
      .where('status', '=', 'answered')
      .orderBy('answered_at')
      .execute()
    return allowedFiles(
      steps.flatMap((step) => step.files ?? []),
      answered.map((row) => ({ ...row, answer: (row.answer ?? {}) as Answer })),
    )
  }

  /** The migrations the owner allowed for this run. */
  private async approvedMigrationsFor(
    trx: Transaction<Database>,
    runId: string,
  ): Promise<{ path: string; content: string }[]> {
    const answered = await trx
      .selectFrom('approval_requests')
      .select(['kind', 'files', 'context_md', 'answer'])
      .where('run_id', '=', runId)
      .where('status', '=', 'answered')
      .where('kind', '=', 'migration')
      .orderBy('answered_at')
      .execute()
    return approvedMigrations(
      answered.map((row) => ({ ...row, answer: (row.answer ?? {}) as Answer })),
    )
  }

  private async work(trx: Transaction<Database>, runId: string): Promise<RunWork> {
    const row = await trx
      .selectFrom('runs')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .innerJoin('projects', 'projects.id', 'tasks.project_id')
      // A first draft has no spec to join.
      .leftJoin('specs', (join) =>
        join
          .onRef('specs.task_id', '=', 'runs.task_id')
          .onRef('specs.version', '=', 'runs.spec_version'),
      )
      .select([
        'runs.id',
        'runs.kind',
        'runs.number as run_number',
        'runs.spec_version',
        'runs.note',
        'runs.continues_run',
        'runs.branch',
        'runs.pr_number',
        'runs.pr_url',
        'runs.base_md',
        'runs.test_command as run_test_command',
        'runs.isolated',
        'projects.id as project_id',
        'projects.run_image',
        'projects.container_env',
        'specs.version',
        'tasks.id as task_id',
        'tasks.number',
        'tasks.title',
        'tasks.description_md',
        'tasks.budget_usd',
        'tasks.start',
        'tasks.mockup_id',
        'projects.key',
        'projects.github_repo',
        'projects.base_branch',
        'projects.setup_command',
        'projects.test_timeout_seconds',
        'specs.id as spec_id',
        'specs.body_md',
        'specs.criteria',
        'specs.approval_note',
        'specs.status as spec_status',
      ])
      .where('runs.id', '=', runId)
      .executeTakeFirstOrThrow()
    const kept =
      row.kind === 'delivery'
        ? await trx
            .selectFrom('artifacts')
            .select(['id', 'copied_from_run'])
            .where('run_id', '=', runId)
            .where('kind', '=', 'plan')
            .where('copied_from_run', 'is not', null)
            .orderBy('created_at', 'desc')
            .executeTakeFirst()
        : undefined
    let previous: RunWork['previous_plans'] = []
    let answers: RunWork['plan_answers'] = []
    let buildAnswerList: NonNullable<RunWork['build_answers']> = []
    let note: string | null = null
    let failedRun: RunWork['failed_run'] = null
    if (row.kind === 'spec' && row.spec_status === 'approved') {
      const failed = await trx
        .selectFrom('runs')
        .select(['number', 'failure_reason'])
        .where('task_id', '=', row.task_id)
        .where('kind', '=', 'delivery')
        .orderBy('number', 'desc')
        .executeTakeFirst()
      const reason = failed?.failure_reason?.trim() ?? ''
      if (failed !== undefined && reason !== '') failedRun = { run: failed.number, reason }
    }
    if (row.kind === 'delivery' && row.spec_version !== null) {
      const { plans, approvals } = await loadPlanHistory(trx, row.task_id)
      if (kept === undefined)
        previous = previousPlans(plans, approvals, row.spec_version, runId).map(
          ({ plan, accepted, specVersion, revision, referenced }) => ({
            run: plan.runNumber,
            spec_version: specVersion ?? row.spec_version!,
            accepted,
            body_md: plan.bodyMd,
            revision,
            referenced,
          }),
        )
      answers = planAnswers(approvals, plans).map((a) => ({
        run: a.run,
        spec_version: a.specVersion ?? row.spec_version!,
        approved: a.approved,
        text: a.text,
        revision: a.revision,
      }))
      buildAnswerList = (await loadBuildAnswers(trx, row.task_id)).map((b) => ({
        run: b.run,
        spec_version: b.specVersion ?? row.spec_version!,
        kind: b.kind,
        decision: b.decision,
        request: b.request,
        text: b.text,
      }))
      note = planNote(plans, approvals, runId)
    }
    const linkRows = await trx
      .selectFrom('project_links')
      .innerJoin('projects', 'projects.id', 'project_links.linked_project_id')
      .select([
        'projects.key',
        'projects.name',
        'project_links.note',
        'projects.github_repo',
        'projects.base_branch',
      ])
      .where('project_links.project_id', '=', row.project_id)
      .orderBy('projects.key')
      .execute()
    const own = await claimPaths(trx, this.machineId, [row.key, ...linkRows.map((l) => l.key)])
    const links = linkRows.map((link) => ({ ...link, ...own(link.key) }))
    // A Start task's delivery run takes both commands from the spec version it carries, not
    // from the task or the project.
    const stated =
      row.start && row.kind === 'delivery' && row.body_md !== null
        ? parseProjectCommands(row.body_md).commands
        : null
    const prototype =
      row.kind === 'delivery' && row.spec_id !== null
        ? ((await new SpecRepository(trx).getPrototype(trx, row.spec_id)) ?? null)
        : null
    const mockup =
      row.kind === 'spec' && row.mockup_id !== null ? await filedMockup(trx, row.mockup_id) : null
    const lessons = row.kind === 'spec' ? await lessonsOf(trx, row.project_id) : []
    return {
      id: row.id,
      number: row.run_number,
      kind: row.kind,
      // Sent only when true: a runner reads an absent value as false.
      ...(row.start ? { start: true } : {}),
      spec_version: row.spec_version,
      note: row.note,
      ...(lessons.length === 0 ? {} : { lessons: lessons.map((lesson) => lesson.text) }),
      failed_run: failedRun,
      base_md: row.base_md,
      task: {
        id: row.task_id,
        key: `${row.key}-${row.number}`,
        title: row.title,
        description_md: row.description_md,
        budget_usd: row.budget_usd === null ? null : Number(row.budget_usd),
      },
      spec:
        row.version === null || row.body_md === null
          ? null
          : {
              version: row.version,
              body_md: row.body_md,
              criteria: row.criteria ?? [],
              approval_note: row.approval_note,
              prototype,
            },
      project: {
        key: row.key,
        ...own(row.key),
        github_repo: row.github_repo,
        base_branch: row.base_branch,
        test_timeout_seconds: row.test_timeout_seconds,
        ...(stated === null
          ? {
              test_command: row.run_test_command ?? (await chosenCommand(trx, row.task_id)),
              setup_command: row.setup_command,
            }
          : startCommands(stated)),
      },
      links,
      isolation:
        row.isolated === true
          ? { run_image: row.run_image, container_env: row.container_env }
          : null,
      mockup:
        mockup === null
          ? null
          : {
              number: mockup.number,
              kit: mockup.kit,
              approximates: mockup.approximates,
              note: mockup.note,
              variant: mockup.variant,
            },
      previous_plans: previous,
      plan_answers: answers,
      build_answers: buildAnswerList,
      plan_note: note,
      kept_plan:
        kept === undefined || kept.copied_from_run === null
          ? null
          : { artifact_id: kept.id, from_run: kept.copied_from_run },
      remote_branch: row.continues_run === null ? row.branch : null,
      continues:
        row.continues_run === null || row.branch === null || row.pr_number === null
          ? null
          : {
              run: row.continues_run,
              branch: row.branch,
              pr_number: row.pr_number,
              pr_url: row.pr_url,
              chain: (await this.chainOf(trx, runId)).slice(1),
            },
    }
  }

  /**
   * Records liveness, and tells the runner which of its runs to stop — cancelled, blocked, or no
   * longer its own — and which have paused, so it can end their processes (spec §6, §8).
   */
  async heartbeat(
    runnerId: string,
    runIds: string[],
  ): Promise<{ cancel: string[]; pause: string[] }> {
    if (runIds.length === 0) return { cancel: [], pause: [] }
    await this.db
      .updateTable('runs')
      .set({ last_heartbeat_at: this.clock() })
      .where('id', 'in', runIds)
      .where('runner_id', '=', runnerId)
      .where('status', 'in', ['running', 'paused'])
      .execute()
    const rows = await this.db
      .selectFrom('runs')
      .select(['id', 'kind', 'status', 'runner_id', 'cancel_requested'])
      .where('id', 'in', runIds)
      .execute()
    const mine = (row: (typeof rows)[number]) => row.runner_id === runnerId
    // A run a removal ended is still the runner's: it learns of it here.
    const removed = new Set(
      (
        await this.db
          .selectFrom('run_failures')
          .select('run_id')
          .where('run_id', 'in', runIds)
          .where('cause', 'in', REMOVAL_CAUSES)
          .execute()
      ).map((row) => row.run_id),
    )
    return {
      cancel: rows
        .filter(
          (row) =>
            row.cancel_requested ||
            !mine(row) ||
            row.status === 'blocked' ||
            row.status === 'cancelled' ||
            removed.has(row.id) ||
            // A title or rephrase run is never paused or blocked: once it is not running (the
            // sweeper may have failed it), its process is stopped.
            ((row.kind === 'title' || row.kind === 'rephrase') && row.status !== 'running'),
        )
        .map((row) => row.id),
      pause: rows
        .filter((row) => mine(row) && !row.cancel_requested && row.status === 'paused')
        .map((row) => row.id),
    }
  }

  async issueToken(runId: string): Promise<{ token: string }> {
    const run = await this.db
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .executeTakeFirst()
    if (run?.status !== 'running')
      throw new ConflictError('Tokens are issued only for a running run')
    const { token, hash } = newToken()
    await this.db
      .insertInto('run_tokens')
      .values({
        run_id: runId,
        token_hash: hash,
        expires_at: new Date(this.clock().getTime() + TOKEN_LIFETIME_MS),
      })
      .execute()
    return { token }
  }

  async retire(token: string): Promise<void> {
    const until = new Date(this.clock().getTime() + RETIRE_GRACE_MS)
    await this.db
      .updateTable('run_tokens')
      .set((eb) => ({ expires_at: eb.fn('least', [eb.ref('expires_at'), eb.val(until)]) }))
      .where('token_hash', '=', hashToken(token))
      .execute()
  }

  /** One transaction: a malformed event refuses the whole batch, so a replay is all or nothing. */
  async ingest(
    context: { runId: string; taskId: string | null; helpId?: string | null },
    events: RunnerEvent[],
  ): Promise<{ accepted: number }> {
    if (events.some((event) => event.run_id !== context.runId)) throw new UnauthorizedError()
    // Before any insert, so a refused batch stores nothing.
    for (const event of events) {
      if ((event.usage.cache_write_5m ?? 0) > event.usage.cache_write)
        throw new ValidationError('usage.cache_write_5m is more than usage.cache_write', {
          event_id: event.id,
        })
    }
    const effects = events.map((event) => effectOf(event))
    return this.db.transaction().execute(async (trx) => {
      let accepted = 0
      for (const [index, event] of events.entries()) {
        const inserted = await trx
          .insertInto('events')
          .values({
            id: event.id,
            run_id: event.run_id,
            phase_id: event.phase_id,
            ts: event.ts,
            type: event.type,
            agent: event.agent,
            model: event.model,
            tool: event.tool,
            target: event.target,
            status: event.status,
            duration_ms: event.duration_ms,
            input: event.usage.input,
            output: event.usage.output,
            cache_read: event.usage.cache_read,
            cache_write: event.usage.cache_write,
            cache_write_5m: event.usage.cache_write_5m ?? 0,
            payload: JSON.stringify(event.payload),
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .returning('id')
          .executeTakeFirst()
        if (inserted === undefined) continue
        accepted += 1
        const effect = effects[index]
        if (effect !== undefined) await this.apply(trx, context, effect)
      }
      if (accepted > 0) {
        // A run with no task belongs to no card: its page reads the project's notice instead.
        if (context.taskId === null) {
          const own = await trx
            .selectFrom('runs')
            .select('kind')
            .where('id', '=', context.runId)
            .executeTakeFirst()
          if (own?.kind === 'mockup') await publishMockupsUpdatedForRun(trx, context.runId)
          else await publishIdeasUpdatedForRun(trx, context.runId)
        } else
          await publish(trx, { topic: 'run.event', runId: context.runId, taskId: context.taskId })
      }
      return { accepted }
    })
  }

  /** A title run ends alone: its card is not moved, whatever the outcome (R7). */
  private async endTitleRun(
    trx: Transaction<Database>,
    runId: string,
    effect: Extract<Effect, { kind: 'run_end' }>,
  ): Promise<void> {
    const stored =
      effect.outcome !== 'suggested' ||
      (await trx
        .selectFrom('artifacts')
        .select('id')
        .where('run_id', '=', runId)
        .where('kind', '=', 'title')
        .executeTakeFirst()) !== undefined
    const status =
      effect.outcome === 'cancelled'
        ? 'cancelled'
        : effect.outcome === 'suggested' && stored
          ? 'succeeded'
          : 'failed'
    await trx
      .updateTable('runs')
      .set({
        status,
        ended_at: effect.at,
        failure_reason: stored ? effect.reason : 'the title agent suggested no title',
        worktree_path: effect.worktreePath,
      })
      .where('id', '=', runId)
      .execute()
    // The card shows the suggestion, or its failure: it reads the task afresh.
    const run = await trx
      .selectFrom('runs')
      .select('task_id')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    if (run.task_id !== null) await publish(trx, { topic: 'task.updated', taskId: run.task_id })
  }

  /**
   * A rephrase run ends alone, its card not moved. A suggested end with a saved suggestion
   * leaves that suggestion pending for the owner; one without fails the run. An end that arrives
   * after the run has ended, as the sweeper fails a lost one, changes nothing.
   */
  private async endRephraseRun(
    trx: Transaction<Database>,
    runId: string,
    effect: Extract<Effect, { kind: 'run_end' }>,
  ): Promise<void> {
    const run = await trx
      .selectFrom('runs')
      .select(['task_id', 'suggestion_md'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    const suggested = effect.outcome === 'suggested'
    const saved = run.suggestion_md !== null
    const status =
      effect.outcome === 'cancelled' ? 'cancelled' : suggested && saved ? 'succeeded' : 'failed'
    const reason =
      suggested && !saved
        ? 'the rephraser saved no suggestion'
        : effect.outcome === 'failed'
          ? (effect.reason ?? 'the rephrase phase failed')
          : effect.reason
    await trx
      .updateTable('runs')
      .set({
        status,
        ended_at: effect.at,
        failure_reason: reason,
        worktree_path: effect.worktreePath,
        ...(status === 'succeeded' ? { suggestion_status: 'pending' as const } : {}),
      })
      .where('id', '=', runId)
      .where('status', '=', 'running')
      .execute()
    if (run.task_id !== null) await publish(trx, { topic: 'task.updated', taskId: run.task_id })
  }

  /**
   * An ideas run ends alone: it has no card. A `suggested` end succeeds the run; a failure keeps
   * its reason, and a run already ended (the sweeper lost it) changes nothing. A failed run never
   * keeps `queued_at`, so it is never claimed again.
   */
  private async endIdeasRun(
    trx: Transaction<Database>,
    runId: string,
    effect: Extract<Effect, { kind: 'run_end' }>,
  ): Promise<void> {
    const status =
      effect.outcome === 'cancelled'
        ? 'cancelled'
        : effect.outcome === 'suggested'
          ? 'succeeded'
          : 'failed'
    await trx
      .updateTable('runs')
      .set({
        status,
        ended_at: effect.at,
        failure_reason: effect.reason,
        queued_at: null,
        worktree_path: effect.worktreePath,
      })
      .where('id', '=', runId)
      .where('status', '=', 'running')
      .execute()
    await publishIdeasUpdatedForRun(trx, runId)
  }

  /**
   * A mockup run ends alone. A `suggested` end succeeds it only when the session saved: kit
   * suggestions for a kits run, variants for the round of a draw run.
   */
  private async endMockupRun(
    trx: Transaction<Database>,
    runId: string,
    effect: Extract<Effect, { kind: 'run_end' }>,
  ): Promise<void> {
    const run = await trx
      .selectFrom('runs')
      .select(['mockup_request', 'mockup_round_id'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    const saved =
      run.mockup_request === 'kits'
        ? (await trx
            .selectFrom('kit_suggestions')
            .select('id')
            .where('run_id', '=', runId)
            .limit(1)
            .executeTakeFirst()) !== undefined
        : run.mockup_round_id !== null &&
          (await trx
            .selectFrom('mockup_variants')
            .select('id')
            .where('round_id', '=', run.mockup_round_id)
            .limit(1)
            .executeTakeFirst()) !== undefined
    const succeeded = effect.outcome === 'suggested' && saved
    const status = effect.outcome === 'cancelled' ? 'cancelled' : succeeded ? 'succeeded' : 'failed'
    await trx
      .updateTable('runs')
      .set({
        status,
        ended_at: effect.at,
        failure_reason: status === 'failed' ? (effect.reason ?? 'the session saved nothing') : null,
        queued_at: null,
        worktree_path: effect.worktreePath,
      })
      .where('id', '=', runId)
      .where('status', '=', 'running')
      .execute()
    await publishMockupsUpdatedForRun(trx, runId)
  }

  /** A spec or delivery run stopped being `running`: its project's waiting claims may take. */
  private async freeSlot(trx: Transaction<Database>, runId: string, taskId: string): Promise<void> {
    await publishSlotChange(trx, taskId, { wake: { runId } })
  }

  /** The final record of a spec or delivery run's end: the runner's, else one the server makes. */
  private finalFailure(
    effect: Extract<Effect, { kind: 'run_end' }>,
    outcome: 'failed' | 'cancelled',
    saved: boolean,
  ): FailureRecord {
    if (!saved)
      return plainFailure('phase_failed', 'the spec-writer saved no spec', {
        stage: 'spec',
        phase: 'spec',
      })
    if (effect.failure !== null) return effect.failure
    if (outcome === 'cancelled')
      return plainFailure('cancelled', effect.reason ?? 'cancelled by the owner')
    const reason =
      effect.reason !== null && effect.reason !== ''
        ? effect.reason
        : effect.outcome === 'suggested'
          ? 'the run ended with the outcome suggested'
          : 'the run failed'
    return plainFailure('other', reason)
  }

  /** A record points at a phase of its own run, or at none. */
  private async checkPhaseOfRun(
    trx: Transaction<Database>,
    runId: string,
    failure: FailureRecord,
  ): Promise<void> {
    if (failure.phaseId === null) return
    const phase = await trx
      .selectFrom('phases')
      .select('id')
      .where('id', '=', failure.phaseId)
      .where('run_id', '=', runId)
      .executeTakeFirst()
    if (phase === undefined)
      throw new ValidationError('failure.phase_id is not a phase of this run', {
        phase_id: failure.phaseId,
      })
  }

  /** A spec phase's worktree, recorded while the run runs; a `run_end` still sets the column. */
  private async recordWorktree(
    trx: Transaction<Database>,
    runId: string,
    worktreePath: string | null,
  ): Promise<void> {
    if (worktreePath === null) return
    await trx
      .updateTable('runs')
      .set({ worktree_path: worktreePath })
      .where('id', '=', runId)
      .where('status', '=', 'running')
      .execute()
  }

  private async apply(
    trx: Transaction<Database>,
    context: { runId: string; taskId: string | null; helpId?: string | null },
    effect: Effect,
  ): Promise<void> {
    const taskId = context.taskId
    switch (effect.kind) {
      case 'phase_start':
        await trx
          .insertInto('phases')
          .values({
            id: effect.phaseId,
            run_id: context.runId,
            name: effect.name,
            attempt: effect.attempt,
            agent: effect.agent,
            model: effect.model,
            status: 'running',
            session_id: effect.sessionId,
            started_at: effect.at,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute()
        // A help is beside the run: it never becomes the run's phase.
        if (effect.name === 'help') return
        await trx
          .updateTable('runs')
          .set((eb) => ({
            current_phase: effect.name,
            fix_loops:
              effect.name === 'build'
                ? eb.fn('greatest', [eb.ref('fix_loops'), eb.val(effect.attempt - 1)])
                : eb.ref('fix_loops'),
          }))
          .where('id', '=', context.runId)
          .execute()
        await this.recordWorktree(trx, context.runId, effect.worktreePath)
        return
      case 'phase_end':
        await trx
          .updateTable('phases')
          .set((eb) => ({
            status: effect.status,
            summary_md: effect.summary,
            reported_cost:
              effect.reportedCost === null ? null : JSON.stringify(effect.reportedCost),
            session_id: eb.fn.coalesce(eb.val(effect.sessionId), eb.ref('session_id')),
            // Once interrupted, always: a later clean process does not undo the lost usage.
            ...(effect.interrupted ? { interrupted: true } : {}),
            ended_at: effect.at,
          }))
          .where('id', '=', effect.phaseId)
          .where('run_id', '=', context.runId)
          .execute()
        return
      case 'phase_resume':
        await trx
          .updateTable('phases')
          .set((eb) => ({
            status: 'running',
            session_id: eb.fn.coalesce(eb.val(effect.sessionId), eb.ref('session_id')),
          }))
          .where('id', '=', effect.phaseId)
          .where('run_id', '=', context.runId)
          .execute()
        if (context.helpId == null)
          await this.recordWorktree(trx, context.runId, effect.worktreePath)
        return
      case 'checkpoint':
        if (context.helpId != null) return
        await trx
          .updateTable('runs')
          .set({ checkpoint: JSON.stringify(effect.checkpoint) })
          .where('id', '=', context.runId)
          .execute()
        return
      case 'block': {
        if (context.helpId != null || taskId === null) return
        await trx
          .updateTable('runs')
          .set({
            status: 'blocked',
            block: JSON.stringify(await this.withResumeTime(trx, effect.block)),
          })
          .where('id', '=', context.runId)
          .execute()
        await trx
          .updateTable('phases')
          .set({ status: 'paused' })
          .where('run_id', '=', context.runId)
          .where('status', '=', 'running')
          .where('name', '!=', 'help')
          .execute()
        const task = await trx
          .selectFrom('tasks')
          .select('state')
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow()
        // A card the owner already moved — a Cancel — stays where it is.
        if (task.state === 'running' || task.state === 'spec_draft')
          await moveTask(trx, taskId, 'block')
        await this.freeSlot(trx, context.runId, taskId)
        return
      }
      case 'plan_approval':
        if (context.helpId != null || taskId === null) return
        await openApproval(
          trx,
          {
            id: effect.approvalId,
            runId: context.runId,
            taskId: taskId,
            phaseId: effect.phaseId,
            kind: 'plan',
            question: effect.question,
            options: [],
            context_md: effect.contextMd,
          },
          this.clock(),
          { recordEvent: false },
        )
        return
      case 'branch_named':
        if (context.helpId != null) return
        await trx
          .updateTable('runs')
          .set({ branch: effect.branch })
          .where('id', '=', context.runId)
          .execute()
        return
      case 'run_failure': {
        if (context.helpId != null) return
        const run = await trx
          .selectFrom('runs')
          .select('kind')
          .where('id', '=', context.runId)
          .executeTakeFirstOrThrow()
        // Only a spec or delivery run keeps a record; the other kinds keep `failure_reason`.
        if (run.kind !== 'spec' && run.kind !== 'delivery') return
        await this.checkPhaseOfRun(trx, context.runId, effect.failure)
        await insertRunFailure(trx, context.runId, effect.failure, {
          final: false,
          eventId: effect.eventId,
          at: effect.at,
        })
        return
      }
      case 'run_end': {
        if (context.helpId != null) return
        const kind = await trx
          .selectFrom('runs')
          .select('kind')
          .where('id', '=', context.runId)
          .executeTakeFirstOrThrow()
        if (kind.kind === 'ideas') {
          await this.endIdeasRun(trx, context.runId, effect)
          return
        }
        if (kind.kind === 'mockup') {
          await this.endMockupRun(trx, context.runId, effect)
          return
        }
        // Every other kind of run has a card.
        if (taskId === null) return
        if (kind.kind === 'title') {
          await this.endTitleRun(trx, context.runId, effect)
          return
        }
        if (kind.kind === 'rephrase') {
          await this.endRephraseRun(trx, context.runId, effect)
          return
        }
        // A draft that ended well but saved nothing failed: there is nothing to review.
        const saved =
          effect.outcome !== 'drafted' ||
          (await trx
            .selectFrom('specs')
            .select('id')
            .where('run_id', '=', context.runId)
            .executeTakeFirst()) !== undefined
        // `suggested` belongs to a title run; on any other run it is a failure.
        const reported = effect.outcome === 'suggested' ? 'failed' : effect.outcome
        const outcome = saved ? reported : 'failed'
        let failureReason: string | null = effect.reason
        if (outcome === 'failed' || outcome === 'cancelled') {
          const record = this.finalFailure(effect, outcome, saved)
          await this.checkPhaseOfRun(trx, context.runId, record)
          failureReason = await endRunWithFailure(
            trx,
            context.runId,
            record,
            effect.eventId,
            effect.at,
          )
        }
        await trx
          .updateTable('runs')
          .set({
            status: outcome === 'review' || outcome === 'drafted' ? 'succeeded' : outcome,
            ended_at: effect.at,
            failure_reason: failureReason,
            // A continuing run carries its pull request from the start: a report without one keeps it.
            ...(effect.prNumber === null ? {} : { pr_number: effect.prNumber }),
            ...(effect.prUrl === null ? {} : { pr_url: effect.prUrl }),
            ...(effect.branch === null ? {} : { branch: effect.branch }),
            worktree_path: effect.worktreePath,
          })
          .where('id', '=', context.runId)
          .execute()
        if (effect.prUrl !== null) {
          await trx
            .insertInto('artifacts')
            .values({
              run_id: context.runId,
              phase_id: null,
              kind: 'pr',
              body_md: `[#${effect.prNumber}](${effect.prUrl})`,
              uri: effect.prUrl,
              data: null,
            })
            .execute()
        }
        await this.freeSlot(trx, context.runId, taskId)
        const task = await trx
          .selectFrom('tasks')
          .select('state')
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow()
        // A run the owner cancelled has already moved its card; its own report moves nothing.
        if (task.state === 'spec_draft') {
          await moveTask(
            trx,
            taskId,
            outcome === 'drafted' ? 'finish_draft' : 'drop_draft',
            await moveFacts(trx, taskId),
          )
          return
        }
        if (task.state !== 'running') return
        const facts = await moveFacts(trx, taskId)
        await moveTask(
          trx,
          taskId,
          outcome === 'review' ? 'finish_review' : 'fail',
          effect.prState === undefined ? facts : { ...facts, prClosed: true },
        )
        return
      }
    }
  }
}
