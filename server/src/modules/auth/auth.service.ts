import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { ValidationError, UnauthorizedError } from '../../shared/errors.js'
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../../shared/password.js'
import { hashToken, newToken } from '../../shared/tokens.js'

export const SESSION_DAYS = 14

/** The user a request acts as. */
export interface Actor {
  id: string
  email: string | null
  is_builtin: boolean
  must_change_password: boolean
}

const USER_COLUMNS = [
  'users.id',
  'users.email',
  'users.is_builtin',
  'users.must_change_password',
] as const

export class AuthService {
  /** A hash to spend the same time on when the email is unknown. */
  private decoy: Promise<string> | undefined

  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date,
  ) {}

  async builtin(): Promise<Actor> {
    return this.db
      .selectFrom('users')
      .select(USER_COLUMNS)
      .where('is_builtin', '=', true)
      .executeTakeFirstOrThrow()
  }

  /** The user and session a cookie token names, while the session lasts. */
  async session(token: string): Promise<{ actor: Actor; sessionId: string } | undefined> {
    const row = await this.db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select([...USER_COLUMNS, 'sessions.id as sessionId'])
      .where('sessions.token_hash', '=', hashToken(token))
      .where('sessions.expires_at', '>', this.clock())
      .executeTakeFirst()
    if (row === undefined) return undefined
    const { sessionId, ...actor } = row
    return { actor, sessionId }
  }

  /** Every failure is the same `UnauthorizedError`, after the same work. */
  async signIn(
    email: string,
    password: string,
  ): Promise<{ actor: Actor; token: string; expires: Date }> {
    const row = await this.db
      .selectFrom('users')
      .select([...USER_COLUMNS, 'users.password_hash'])
      .where((eb) => eb(eb.fn('lower', ['users.email']), '=', email.trim().toLowerCase()))
      .where('is_builtin', '=', false)
      .executeTakeFirst()
    this.decoy ??= hashPassword('decoy password for timing')
    const stored = row?.password_hash ?? (await this.decoy)
    const ok = await verifyPassword(password, stored)
    if (row === undefined || row.password_hash === null || !ok) throw new UnauthorizedError()
    const { password_hash: _hash, ...actor } = row
    const { token, expires } = await this.createSession(this.db, actor.id)
    return { actor, token, expires }
  }

  /** A session for the user, in the given transaction or connection. */
  async createSession(
    db: Kysely<Database>,
    userId: string,
  ): Promise<{ token: string; expires: Date }> {
    const { token, hash } = newToken()
    const expires = new Date(this.clock().getTime() + SESSION_DAYS * 86_400_000)
    await db
      .insertInto('sessions')
      .values({ id: randomUUID(), user_id: userId, token_hash: hash, expires_at: expires })
      .execute()
    return { token, expires }
  }

  async signOut(sessionId: string): Promise<void> {
    await this.db.deleteFrom('sessions').where('id', '=', sessionId).execute()
  }

  /** Changes the password, clears the one-time flag and ends the user's other sessions. */
  async changePassword(
    actor: Actor,
    sessionId: string,
    current: string,
    next: string,
  ): Promise<void> {
    const row = await this.db
      .selectFrom('users')
      .select('password_hash')
      .where('id', '=', actor.id)
      .executeTakeFirst()
    if (row?.password_hash == null || !(await verifyPassword(current, row.password_hash))) {
      throw new UnauthorizedError()
    }
    if (next.length < MIN_PASSWORD_LENGTH) {
      throw new ValidationError(`The password must be at least ${MIN_PASSWORD_LENGTH} characters`, {
        field: 'next',
      })
    }
    const hash = await hashPassword(next)
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('users')
        .set({ password_hash: hash, must_change_password: false })
        .where('id', '=', actor.id)
        .execute()
      await trx
        .deleteFrom('sessions')
        .where('user_id', '=', actor.id)
        .where('id', '<>', sessionId)
        .execute()
    })
  }
}
