import { Kysely, sql } from 'kysely'

// Claude accounts the owner names on a local board, each holding an encrypted token from
// `claude setup-token`, and each project's choice of how its Claude Code processes sign in.
// A project that exists now keeps the machine's login; a project made later starts with nothing
// chosen (null).
export async function up(db: Kysely<any>): Promise<void> {
  await sql`create table claude_accounts (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    token_enc text not null,
    token_saved_at timestamptz not null default now()
  )`.execute(db)
  await sql`create unique index claude_accounts_name_lower on claude_accounts (lower(name))`.execute(
    db,
  )
  await sql`alter table projects
    add column claude_signin text
      constraint projects_claude_signin_values check (claude_signin in ('machine', 'account')),
    add column claude_account_id uuid references claude_accounts (id) on delete restrict,
    add constraint projects_claude_account_when_account check (
      coalesce(claude_signin = 'account', false) = (claude_account_id is not null)
    )`.execute(db)
  await sql`update projects set claude_signin = 'machine'`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`alter table projects
    drop constraint projects_claude_account_when_account,
    drop column claude_account_id,
    drop column claude_signin`.execute(db)
  await sql`drop table claude_accounts`.execute(db)
}
