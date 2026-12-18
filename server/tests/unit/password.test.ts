import { describe, expect, it } from 'vitest'
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../../src/shared/password.js'

const PASSWORD = 'correct horse battery'

describe('password module (AC5)', () => {
  it('hashes twice to different texts, each verifying only its own password', async () => {
    const a = await hashPassword(PASSWORD)
    const b = await hashPassword(PASSWORD)
    expect(a).not.toBe(b)
    expect(await verifyPassword(PASSWORD, a)).toBe(true)
    expect(await verifyPassword(PASSWORD, b)).toBe(true)
    expect(await verifyPassword('another password!', a)).toBe(false)
  })

  it('does not store the password', async () => {
    expect(await hashPassword(PASSWORD)).not.toContain(PASSWORD)
  })

  it.each([
    ['eleven characters', 'a'.repeat(11), false],
    ['twelve characters', 'a'.repeat(12), true],
  ])('%s', async (_name, password, accepted) => {
    expect(MIN_PASSWORD_LENGTH).toBe(12)
    if (accepted) await expect(hashPassword(password)).resolves.toBeTypeOf('string')
    else await expect(hashPassword(password)).rejects.toThrow(/at least 12/)
  })

  it('refuses a malformed stored hash', async () => {
    expect(await verifyPassword(PASSWORD, 'nonsense')).toBe(false)
  })
})
