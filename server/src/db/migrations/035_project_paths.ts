import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import { Kysely, sql } from 'kysely'

// The machine this migration runs on, named as the server names it (`MACHINE_ID`, else the host).
const machine = () => process.env.MACHINE_ID?.trim() || hostname()
const home = () => process.env.BOARD_HOME?.trim() || join(homedir(), '.aidp')

// A project's repository path is a fact about one machine: one row per project and machine. A
// machine with no row uses the board's clone under its own home, so a kept clone stores nothing.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`create table project_paths (
    project_id uuid not null references projects (id) on delete cascade,
    machine_id text not null constraint project_paths_machine_id_not_empty check (length(machine_id) > 0),
    repo_path text not null constraint project_paths_repo_path_not_empty check (length(repo_path) > 0),
    primary key (project_id, machine_id),
    constraint project_paths_machine_repo_path_key unique (machine_id, repo_path)
  )`.execute(db)
  await sql`insert into project_paths (project_id, machine_id, repo_path)
    select id, ${machine()}, repo_path from projects where not repo_kept`.execute(db)
  await sql`alter table projects drop column repo_path`.execute(db)
  await sql`alter table projects drop column repo_kept`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`alter table projects add column repo_path text`.execute(db)
  await sql`alter table projects add column repo_kept boolean not null default false`.execute(db)
  await sql`update projects p set repo_path = pp.repo_path
    from project_paths pp where pp.project_id = p.id and pp.machine_id = ${machine()}`.execute(db)
  await sql`update projects set repo_path = ${home()} || '/repos/' || key, repo_kept = true
    where repo_path is null`.execute(db)
  await sql`alter table projects alter column repo_path set not null`.execute(db)
  await sql`alter table projects add constraint projects_repo_path_key unique (repo_path)`.execute(
    db,
  )
  await sql`drop table project_paths`.execute(db)
}
