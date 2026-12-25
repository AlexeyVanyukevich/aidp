import { Kysely, sql } from 'kysely'

// A spec version's prototype: one static HTML page, with the labels of the states it shows and
// the parts the component kit lacks. It belongs to its version alone and goes with it.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('spec_prototypes')
    .addColumn('spec_id', 'uuid', (col) =>
      col.primaryKey().references('specs.id').onDelete('cascade'),
    )
    .addColumn('html', 'text', (col) => col.notNull())
    .addColumn('states', 'jsonb', (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn('kit_gaps', 'jsonb', (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('spec_prototypes').execute()
}
