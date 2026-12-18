import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { addUser, handOver, resetUser } from '../../src/modules/auth/users.service.js'
import { verifyPassword } from '../../src/shared/password.js'
import { seedProject } from './fixtures.js'
import {
  addMember,
  buildTestApp,
  builtinUserId,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'

beforeEach(resetDb)
afterAll(closeTestDb)
const db = () => getTestDb()

const owners = async (key: string) =>
  db()
    .selectFrom('project_members')
    .innerJoin('projects', 'projects.id', 'project_members.project_id')
    .select(['project_members.user_id', 'project_members.role'])
    .where('projects.key', '=', key)
    .execute()

describe('the operator functions (AC19)', () => {
  it('adds an account once, resets it, and hands projects over', async () => {
    const added = await addUser(db(), 'Ann@example.com')
    expect(added.password.length).toBeGreaterThanOrEqual(12)
    const row = await db()
      .selectFrom('users')
      .selectAll()
      .where('id', '=', added.id)
      .executeTakeFirstOrThrow()
    expect(row.must_change_password).toBe(true)
    expect(row.password_hash).not.toContain(added.password)
    expect(await verifyPassword(added.password, row.password_hash ?? '')).toBe(true)

    await expect(addUser(db(), 'ann@EXAMPLE.com')).rejects.toThrow(/already has an account/)

    const app = await buildTestApp({ config: { authMode: 'hosted' } })
    await signIn(app, 'ann@example.com', added.password)
    expect(await db().selectFrom('sessions').select('id').execute()).toHaveLength(1)
    await app.close()
    const reset = await resetUser(db(), 'ann@example.com')
    expect(reset.password).not.toBe(added.password)
    expect(await db().selectFrom('sessions').select('id').execute()).toHaveLength(0)
    const after = await db()
      .selectFrom('users')
      .select(['password_hash', 'must_change_password'])
      .where('id', '=', added.id)
      .executeTakeFirstOrThrow()
    expect(after.must_change_password).toBe(true)
    expect(await verifyPassword(reset.password, after.password_hash ?? '')).toBe(true)

    const builtin = await builtinUserId()
    const one = await seedProject(db(), { key: 'ONE' })
    const two = await seedProject(db(), { key: 'TWO' })
    for (const project of [one, two]) await addMember(project.id, builtin)
    await db().updateTable('project_members').set({ role: 'owner' }).execute()

    expect(await handOver(db(), 'ann@example.com', ['ONE'])).toEqual(['ONE'])
    expect(await owners('ONE')).toEqual([{ user_id: added.id, role: 'owner' }])
    expect(await owners('TWO')).toEqual([{ user_id: builtin, role: 'owner' }])

    expect(await handOver(db(), 'ann@example.com')).toEqual(['TWO'])
    expect(await owners('TWO')).toEqual([{ user_id: added.id, role: 'owner' }])
  })

  it('refuses an unknown account or project', async () => {
    await expect(resetUser(db(), 'nobody@example.com')).rejects.toThrow(/No account/)
    const user = await createUser('b@example.com')
    await createProject('KEEP', user.id)
    await expect(handOver(db(), 'b@example.com', ['NOPE'])).rejects.toThrow(/No project/)
  })
})
