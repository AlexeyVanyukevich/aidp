import { Kysely, sql } from 'kysely'

// The final result of a pull request, with GitHub's time, for the delivery report. An open or
// unreadable pull request is never stored.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('pull_results')
    .addColumn('project_id', 'uuid', (col) =>
      col.notNull().references('projects.id').onDelete('cascade'),
    )
    .addColumn('pr_number', 'integer', (col) => col.notNull())
    .addColumn('result', 'text', (col) => col.notNull())
    .addColumn('at', 'timestamptz', (col) => col.notNull())
    .addPrimaryKeyConstraint('pull_results_pkey', ['project_id', 'pr_number'])
    .addCheckConstraint('pull_results_result_known', sql`result in ('merged', 'closed')`)
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('pull_results').execute()
}
