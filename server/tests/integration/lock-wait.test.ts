import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { seedProject, seedTask } from './fixtures.js'
import { untilBlocked, untilLocked, within } from './lock-wait.js'

const never = (): Promise<never> => new Promise<never>(() => undefined)

beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await closeTestDb()
})

type WithinRow = { name: string; make: () => Promise<unknown>; ms: number; expected: string }
const withinRows: WithinRow[] = [
  {
    name: 'a promise that never settles rejects naming the stage and the limit',
    make: never,
    ms: 50,
    expected: 'rejects',
  },
  {
    name: 'a promise that resolves gives its value',
    make: () => Promise.resolve(7),
    ms: 50,
    expected: 'resolves',
  },
]

describe('within', () => {
  it.each(withinRows)('$name', async (row) => {
    if (row.expected === 'rejects') {
      const error = await within(row.make(), row.ms, 'the request').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('the request')
      expect((error as Error).message).toContain('50')
    } else {
      await expect(within(row.make(), row.ms, 'the request')).resolves.toBe(7)
    }
  })
})

describe('untilLocked', () => {
  it('rejects with the holder error at once when the holder fails first', async () => {
    const started = Date.now()
    const holder = Promise.reject(new Error('boom'))
    await expect(untilLocked(never(), holder, 5_000)).rejects.toThrow('boom')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('resolves when locked resolves', async () => {
    await expect(untilLocked(Promise.resolve(), never(), 5_000)).resolves.toBeUndefined()
  })

  it("rejects naming the holder's lock when neither settles", async () => {
    await expect(untilLocked(never(), never(), 50)).rejects.toThrow("the holder's lock")
  })
})

describe('untilBlocked', () => {
  it('resolves once a backend waits on a row lock', async () => {
    const { id } = await seedTask(getTestDb(), (await seedProject(getTestDb())).id)
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let locked!: () => void
    const isLocked = new Promise<void>((resolve) => (locked = resolve))
    const holder = getTestDb()
      .transaction()
      .execute(async (trx) => {
        await sql`select id from tasks where id = ${id} for update`.execute(trx)
        locked()
        await held
      })
    let waiter: Promise<unknown> | undefined
    try {
      await untilLocked(isLocked, holder, 5_000)
      waiter = sql`select id from tasks where id = ${id} for update`.execute(getTestDb())
      await expect(untilBlocked(getTestDb(), 5_000)).resolves.toBeUndefined()
    } finally {
      release()
      await within(holder, 5_000, 'the holder')
      if (waiter !== undefined) await within(waiter, 5_000, 'the waiter')
    }
  })

  it('rejects when no backend waits', async () => {
    await expect(untilBlocked(getTestDb(), 200)).rejects.toThrow('blocked on a lock')
  })
})

describe('a failure inside a held transaction', () => {
  it('leaves no open transaction, so resetDb finishes', async () => {
    const { id } = await seedTask(getTestDb(), (await seedProject(getTestDb())).id)
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let locked!: () => void
    const isLocked = new Promise<void>((resolve) => (locked = resolve))
    const holder = getTestDb()
      .transaction()
      .execute(async (trx) => {
        await sql`select id from tasks where id = ${id} for update`.execute(trx)
        locked()
        await held
      })
    const body = async (): Promise<void> => {
      try {
        await untilLocked(isLocked, holder, 5_000)
        throw new Error('assertion failed')
      } finally {
        release()
        await within(holder, 5_000, 'the holder')
      }
    }
    await expect(body()).rejects.toThrow('assertion failed')
    await within(resetDb(), 5_000, 'resetDb')
  })
})
