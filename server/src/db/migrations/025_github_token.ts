import { Kysely, sql } from 'kysely'

// A project's GitHub token, encrypted with AES-256-GCM (nonce, tag and ciphertext in one text).
export async function up(db: Kysely<any>): Promise<void> {
  await sql`alter table projects add column github_token_enc text`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`alter table projects drop column github_token_enc`.execute(db)
}
