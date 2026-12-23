import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../shared/errors.js'
import { hashPassword, MIN_PASSWORD_LENGTH } from '../../shared/password.js'
import { hashToken, newToken } from '../../shared/tokens.js'
import { memberRole } from './access.js'
import type { Actor, AuthService } from './auth.service.js'
import { cleanEmail } from './users.service.js'

export const INVITATION_DAYS = 7

export interface InvitationView {
  id: string
  email: string
  expires_at: Date
}

const UNIQUE_VIOLATION = '23505'

export class InvitationService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date,
    private readonly auth: AuthService,
  ) {}

  /** Only the project's owner invites, lists or revokes. */
  private async ownedBy(key: string, actorId: string): Promise<string> {
    const project = await this.db
      .selectFrom('projects')
      .select('id')
      .where('key', '=', key)
      .executeTakeFirst()
    if (project === undefined) throw new NotFoundError(`No project ${key}`)
    if ((await memberRole(this.db, project.id, actorId)) !== 'owner') {
      throw new ForbiddenError('Only the owner of a project manages its invitations')
    }
    return project.id
  }

  /** The token is in the answer once; only its hash is kept. A second one replaces the first. */
  async create(
    key: string,
    actorId: string,
    email: string,
  ): Promise<InvitationView & { token: string }> {
    const projectId = await this.ownedBy(key, actorId)
    const clean = cleanEmail(email)
    const taken = await this.db
      .selectFrom('users')
      .select('id')
      .where((eb) => eb(eb.fn('lower', ['email']), '=', clean.toLowerCase()))
      .executeTakeFirst()
    if (taken !== undefined) {
      throw new ConflictError(
        `${clean} already has an account: add that person as a member instead`,
      )
    }
    const { token, hash } = newToken()
    const expires = new Date(this.clock().getTime() + INVITATION_DAYS * 86_400_000)
    const row = await this.db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('invitations')
        .where('project_id', '=', projectId)
        .where((eb) => eb(eb.fn('lower', ['email']), '=', clean.toLowerCase()))
        .execute()
      return trx
        .insertInto('invitations')
        .values({
          project_id: projectId,
          email: clean,
          token_hash: hash,
          invited_by: actorId,
          expires_at: expires,
        })
        .returning(['id', 'email', 'expires_at'])
        .executeTakeFirstOrThrow()
    })
    return { ...row, token }
  }

  async list(key: string, actorId: string): Promise<InvitationView[]> {
    const projectId = await this.ownedBy(key, actorId)
    return this.db
      .selectFrom('invitations')
      .select(['id', 'email', 'expires_at'])
      .where('project_id', '=', projectId)
      .where('expires_at', '>', this.clock())
      .orderBy('created_at')
      .execute()
  }

  async revoke(key: string, actorId: string, id: string): Promise<void> {
    const projectId = await this.ownedBy(key, actorId)
    const result = await this.db
      .deleteFrom('invitations')
      .where('id', '=', id)
      .where('project_id', '=', projectId)
      .executeTakeFirst()
    if (result.numDeletedRows === 0n) throw new NotFoundError('No such invitation')
  }

  /**
   * The token is claimed first, by deleting its row, so a second request for it finds nothing.
   * Every failure the caller could probe is the same `UnauthorizedError`.
   */
  async accept(
    token: string,
    password: string,
  ): Promise<{ actor: Actor; token: string; expires: Date }> {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new ValidationError(`The password must be at least ${MIN_PASSWORD_LENGTH} characters`, {
        field: 'password',
      })
    }
    // Hashed for every token, so a known one costs the same time as an unknown one.
    const passwordHash = await hashPassword(password)
    try {
      return await this.db.transaction().execute(async (trx) => {
        const claimed = await trx
          .deleteFrom('invitations')
          .where('token_hash', '=', hashToken(token))
          .where('expires_at', '>', this.clock())
          .returning(['project_id', 'email'])
          .executeTakeFirst()
        if (claimed === undefined) throw new UnauthorizedError()
        const user = await trx
          .insertInto('users')
          .values({
            email: claimed.email,
            password_hash: passwordHash,
            must_change_password: false,
          })
          .returning(['id', 'email', 'is_builtin', 'must_change_password'])
          .executeTakeFirstOrThrow()
        await trx
          .insertInto('project_members')
          .values({ project_id: claimed.project_id, user_id: user.id, role: 'member' })
          .execute()
        const session = await this.auth.createSession(trx, user.id)
        return { actor: user, ...session }
      })
    } catch (error) {
      // An account made by the operator in the meantime.
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw new UnauthorizedError()
      throw error
    }
  }
}
