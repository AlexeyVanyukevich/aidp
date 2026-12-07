import { Kysely, sql } from 'kysely'

// The kind of a proposal: a finding is something wrong, an improvement something that could be
// better. An improvement is never related, so it never pauses a run or carries a workaround.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`alter table proposals add column kind text not null default 'finding'`.execute(db)
  await sql`alter table proposals add constraint proposals_kind_known
    check (kind in ('finding', 'improvement'))`.execute(db)
  await sql`alter table proposals add constraint proposals_improvement_unrelated
    check (kind <> 'improvement' or not related)`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse rather than delete: dropping the column would turn an improvement into a finding.
  const { rows } = await sql<{
    n: string
  }>`select count(*)::text as n from proposals where kind = 'improvement'`.execute(db)
  if (Number(rows[0]?.n ?? 0) > 0) {
    throw new Error(
      'Cannot roll back 019: improvement proposals exist, and would turn into findings.',
    )
  }
  await sql`alter table proposals drop constraint proposals_improvement_unrelated`.execute(db)
  await sql`alter table proposals drop constraint proposals_kind_known`.execute(db)
  await sql`alter table proposals drop column kind`.execute(db)
}
