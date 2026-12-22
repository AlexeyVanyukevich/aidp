import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { decryptSecret, encryptSecret } from '../../src/modules/github/secrets.js'

const KEY = randomBytes(32)

describe('a secret at rest', () => {
  it('is not the token, decrypts back, and differs between two saves', () => {
    const first = encryptSecret('ghp_token', KEY)
    const second = encryptSecret('ghp_token', KEY)
    expect(first).not.toContain('ghp_token')
    expect(second).not.toBe(first)
    expect(decryptSecret(first, KEY)).toBe('ghp_token')
    expect(decryptSecret(second, KEY)).toBe('ghp_token')
  })
})
