import { Kysely, sql } from 'kysely'

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '))

// Repeated here rather than imported, as in 001: a migration records what was applied.
const EARLIER_CAUSES = [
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
  'other',
]
const REMOVAL_CAUSES = ['runner_removed', 'member_removed']

async function allowCauses(db: Kysely<any>, causes: readonly string[]): Promise<void> {
  await sql`alter table run_failures drop constraint run_failures_cause_known`.execute(db)
  await sql`alter table run_failures add constraint run_failures_cause_known
    check (cause in (${list(causes)}))`.execute(db)
}

// A user's own machines on a hosted board, each with a key of its own, stored only as its SHA-256.
// A removed runner keeps its row, so the runs it held still name it.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`create table runners (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references users (id) on delete cascade,
    name text not null constraint runners_name_length check (length(name) between 1 and 60),
    key_hash text not null constraint runners_key_hash unique,
    all_projects boolean not null,
    created_at timestamptz not null default now(),
    last_seen_at timestamptz,
    removed_at timestamptz
  )`.execute(db)
  await sql`create unique index runners_owner_name on runners (owner_id, lower(name))
    where removed_at is null`.execute(db)
  await sql`create table runner_projects (
    runner_id uuid not null references runners (id) on delete cascade,
    project_id uuid not null references projects (id) on delete cascade,
    primary key (runner_id, project_id)
  )`.execute(db)
  await allowCauses(db, [...EARLIER_CAUSES, ...REMOVAL_CAUSES])
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`update run_failures set cause = 'other'
    where cause in (${list(REMOVAL_CAUSES)})`.execute(db)
  await allowCauses(db, EARLIER_CAUSES)
  await sql`drop table runner_projects`.execute(db)
  await sql`drop table runners`.execute(db)
}
