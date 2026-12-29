import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'

export interface AccountView {
  id: string
  name: string
  token_saved_at: Date
  /** The keys of the projects using it. */
  projects: string[]
}

/** The constraint that keeps account names unique ignoring case. */
const NAME_INDEX = 'claude_accounts_name_lower'

export function isTakenAccountName(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505' &&
    (error as { constraint?: string }).constraint === NAME_INDEX
  )
}

export class ClaudeAccountRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async list(): Promise<AccountView[]> {
    const accounts = await this.db
      .selectFrom('claude_accounts')
      .select(['id', 'name', 'token_saved_at'])
      .orderBy(sql`lower(name)`)
      .execute()
    const users = await this.db
      .selectFrom('projects')
      .select(['key', 'claude_account_id'])
      .where('claude_account_id', 'is not', null)
      .orderBy('key')
      .execute()
    return accounts.map((account) => ({
      ...account,
      projects: users.filter((row) => row.claude_account_id === account.id).map((row) => row.key),
    }))
  }

  async get(id: string): Promise<AccountView | undefined> {
    return (await this.list()).find((account) => account.id === id)
  }

  async add(name: string, tokenEnc: string): Promise<string> {
    const row = await this.db
      .insertInto('claude_accounts')
      .values({ name, token_enc: tokenEnc })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** False for an unknown id. */
  async replaceToken(id: string, tokenEnc: string): Promise<boolean> {
    const result = await this.db
      .updateTable('claude_accounts')
      .set({ token_enc: tokenEnc, token_saved_at: new Date() })
      .where('id', '=', id)
      .executeTakeFirst()
    return Number(result.numUpdatedRows) > 0
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('claude_accounts')
      .where('id', '=', id)
      .executeTakeFirst()
    return Number(result.numDeletedRows) > 0
  }
}
