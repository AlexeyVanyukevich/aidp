import { endWork } from '../runners/endings.js'
import { randomBytes } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { hashPassword } from '../../shared/password.js'

/** Printed once to the operator and never logged: 24 characters, well over the 12 required. */
function oneTimePassword(): string {
  return randomBytes(18).toString('base64url')
}

export function cleanEmail(email: string): string {
  const clean = email.trim()
  if (!/^[^\s@]+@[^\s@]+$/.test(clean) || clean.length > 320) {
    throw new ValidationError('That is not an email address', { field: 'email' })
  }
  return clean
}

/** Creates an account that must change its one-time password at first sign-in. */
export async function addUser(
  db: Kysely<Database>,
  email: string,
): Promise<{ id: string; email: string; password: string }> {
  const clean = cleanEmail(email)
  const taken = await db
    .selectFrom('users')
    .select('id')
    .where((eb) => eb(eb.fn('lower', ['email']), '=', clean.toLowerCase()))
    .executeTakeFirst()
  if (taken !== undefined) throw new ConflictError(`${clean} already has an account`)
  const password = oneTimePassword()
  const row = await db
    .insertInto('users')
    .values({
      email: clean,
      password_hash: await hashPassword(password),
      must_change_password: true,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { id: row.id, email: clean, password }
}

/** A new one-time password, and every session of the user gone. */
export async function resetUser(
  db: Kysely<Database>,
  email: string,
): Promise<{ id: string; email: string; password: string }> {
  const clean = cleanEmail(email)
  const user = await db
    .selectFrom('users')
    .select(['id', 'email'])
    .where((eb) => eb(eb.fn('lower', ['email']), '=', clean.toLowerCase()))
    .where('is_builtin', '=', false)
    .executeTakeFirst()
  if (user === undefined) throw new NotFoundError(`No account for ${clean}`)
  const password = oneTimePassword()
  const hash = await hashPassword(password)
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('users')
      .set({ password_hash: hash, must_change_password: true })
      .where('id', '=', user.id)
      .execute()
    await trx.deleteFrom('sessions').where('user_id', '=', user.id).execute()
  })
  return { id: user.id, email: user.email ?? clean, password }
}

/**
 * Makes the user the owner of the named projects, or of every project the built-in user owns.
 * The previous owner stops being a member. Returns the keys handed over.
 */
export async function handOver(
  db: Kysely<Database>,
  email: string,
  keys: string[] = [],
  clock: () => Date = () => new Date(),
): Promise<{ keys: string[]; failed: number }> {
  const clean = cleanEmail(email)
  const user = await db
    .selectFrom('users')
    .select('id')
    .where((eb) => eb(eb.fn('lower', ['email']), '=', clean.toLowerCase()))
    .executeTakeFirst()
  if (user === undefined) throw new NotFoundError(`No account for ${clean}`)
  return db.transaction().execute(async (trx) => {
    let failed = 0
    let projects: { id: string; key: string }[]
    if (keys.length > 0) {
      projects = await trx
        .selectFrom('projects')
        .select(['id', 'key'])
        .where('key', 'in', keys)
        .execute()
      const missing = keys.filter((key) => !projects.some((project) => project.key === key))
      if (missing.length > 0) throw new NotFoundError(`No project ${missing.join(', ')}`)
    } else {
      projects = await trx
        .selectFrom('projects')
        .innerJoin('project_members', 'project_members.project_id', 'projects.id')
        .innerJoin('users', 'users.id', 'project_members.user_id')
        .select(['projects.id', 'projects.key'])
        .where('users.is_builtin', '=', true)
        .where('project_members.role', '=', 'owner')
        .execute()
    }
    for (const project of projects) {
      const previous = await trx
        .selectFrom('project_members')
        .innerJoin('users', 'users.id', 'project_members.user_id')
        .select('users.id')
        .where('project_members.project_id', '=', project.id)
        .where('project_members.role', '=', 'owner')
        .where('users.id', '!=', user.id)
        .where('users.is_builtin', '=', false)
        .execute()
      await trx
        .deleteFrom('project_members')
        .where('project_id', '=', project.id)
        .where((eb) => eb.or([eb('role', '=', 'owner'), eb('user_id', '=', user.id)]))
        .execute()
      await trx
        .insertInto('project_members')
        .values({ project_id: project.id, user_id: user.id, role: 'owner' })
        .execute()
      for (const owner of previous)
        failed += await endWork(trx, { projectId: project.id, userId: owner.id }, clock())
    }
    return { keys: projects.map((project) => project.key), failed }
  })
}
