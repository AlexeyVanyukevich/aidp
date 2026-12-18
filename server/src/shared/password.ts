import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

export const MIN_PASSWORD_LENGTH = 12

const KEY_LENGTH = 64

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, (error, key) => (error ? reject(error) : resolve(key)))
  })
}

/** A salted scrypt hash, `scrypt$<salt>$<key>` in base64url. Refuses a password under 12 characters. */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`A password must be at least ${MIN_PASSWORD_LENGTH} characters`)
  }
  const salt = randomBytes(16)
  const key = await derive(password, salt)
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`
}

/** Compares in constant time; a malformed stored text never matches. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltText, keyText, ...rest] = stored.split('$')
  if (scheme !== 'scrypt' || saltText === undefined || keyText === undefined || rest.length > 0) {
    return false
  }
  const expected = Buffer.from(keyText, 'base64url')
  if (expected.length !== KEY_LENGTH) return false
  const actual = await derive(password, Buffer.from(saltText, 'base64url'))
  return timingSafeEqual(actual, expected)
}
