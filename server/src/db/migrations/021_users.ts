import { Kysely, sql } from 'kysely'

// Users, sessions and project membership. One built-in user is the owner of every existing
// project and the author of every existing task and run, so a local install works as before.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('users')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('email', 'text')
    .addColumn('password_hash', 'text')
    .addColumn('is_builtin', 'boolean', (col) => col.notNull().defaultTo(false))
    .addColumn('must_change_password', 'boolean', (col) => col.notNull().defaultTo(false))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute()
  await sql`create unique index users_email_lower_key on users (lower(email))`.execute(db)
  await sql`create unique index users_one_builtin on users (is_builtin) where is_builtin`.execute(
    db,
  )

  await db.schema
    .createTable('sessions')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('user_id', 'uuid', (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addColumn('token_hash', 'text', (col) => col.notNull().unique())
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('expires_at', 'timestamptz', (col) => col.notNull())
    .execute()

  await db.schema
    .createTable('project_members')
    .addColumn('project_id', 'uuid', (col) =>
      col.notNull().references('projects.id').onDelete('cascade'),
    )
    .addColumn('user_id', 'uuid', (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addColumn('role', 'text', (col) => col.notNull())
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint('project_members_pkey', ['project_id', 'user_id'])
    .addCheckConstraint('project_members_role_known', sql`role in ('owner', 'member')`)
    .execute()

  await sql`alter table tasks add column created_by uuid references users(id)`.execute(db)
  await sql`alter table runs add column started_by uuid references users(id)`.execute(db)

  const builtin = await sql<{ id: string }>`
    insert into users (is_builtin) values (true) returning id`.execute(db)
  const id = builtin.rows[0]!.id
  await sql`insert into project_members (project_id, user_id, role)
    select id, ${id}, 'owner' from projects`.execute(db)
  await sql`update tasks set created_by = ${id}`.execute(db)
  await sql`update runs set started_by = ${id}`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse rather than delete: dropping the tables would lose the accounts the owner made.
  const { rows } = await sql<{ n: string }>`select count(*)::text as n
    from users where not is_builtin`.execute(db)
  if (Number(rows[0]?.n ?? 0) > 0) {
    throw new Error('Cannot roll back 021: user accounts exist, and would be lost.')
  }
  await sql`alter table runs drop column started_by`.execute(db)
  await sql`alter table tasks drop column created_by`.execute(db)
  await db.schema.dropTable('project_members').execute()
  await db.schema.dropTable('sessions').execute()
  await db.schema.dropTable('users').execute()
}
