import { describe, expect, it } from 'vitest'
import { testDatabaseName, testDatabaseServer, withDatabase } from '../test-database.js'

const URLS: { name: string; url: string; expected: string }[] = [
  {
    name: 'with a password',
    url: 'postgres://postgres:root@localhost:5432/postgres',
    expected: 'postgres://postgres:root@localhost:5432/aidp_test_x',
  },
  {
    name: 'with no password',
    url: 'postgres://runner@localhost/postgres',
    expected: 'postgres://runner@localhost/aidp_test_x',
  },
  {
    name: 'with another port and an encoded password',
    url: 'postgres://u:p%40ss@db.example:6543/admin',
    expected: 'postgres://u:p%40ss@db.example:6543/aidp_test_x',
  },
  {
    name: 'with query parameters',
    url: 'postgresql://u:p@localhost:5432/postgres?sslmode=disable&application_name=ci',
    expected: 'postgresql://u:p@localhost:5432/aidp_test_x?sslmode=disable&application_name=ci',
  },
  {
    name: 'with no database name',
    url: 'postgres://u:p@localhost:5432',
    expected: 'postgres://u:p@localhost:5432/aidp_test_x',
  },
]

describe('withDatabase', () => {
  it.each(URLS)('$name', ({ url, expected }) => {
    expect(withDatabase(url, 'aidp_test_x')).toBe(expected)
  })
})

describe('testDatabaseName', () => {
  it.each([
    { name: 'zero bytes', bytes: Buffer.alloc(16), expected: `aidp_test_${'0'.repeat(32)}` },
    {
      name: 'mixed bytes, in lowercase hex',
      bytes: Buffer.from('00ff10abcdef0123456789abcdef0a0b', 'hex'),
      expected: 'aidp_test_00ff10abcdef0123456789abcdef0a0b',
    },
  ])('$name', ({ bytes, expected }) => {
    expect(testDatabaseName(bytes)).toBe(expected)
  })

  it('makes a fresh name of 42 bytes each time, well under 63', () => {
    const a = testDatabaseName()
    expect(a).toMatch(/^aidp_test_[0-9a-f]{32}$/)
    expect(Buffer.byteLength(a)).toBeLessThanOrEqual(63)
    expect(testDatabaseName()).not.toBe(a)
  })
})

describe('testDatabaseServer', () => {
  it.each([
    { name: 'unset', env: {}, expected: undefined },
    { name: 'empty', env: { TEST_DATABASE_URL: '' }, expected: undefined },
    { name: 'blank', env: { TEST_DATABASE_URL: '  ' }, expected: undefined },
    {
      name: 'a URL, trimmed',
      env: { TEST_DATABASE_URL: ' postgres://u@h/postgres ' },
      expected: 'postgres://u@h/postgres',
    },
  ])('$name', ({ env, expected }) => {
    expect(testDatabaseServer(env)).toBe(expected)
  })
})
