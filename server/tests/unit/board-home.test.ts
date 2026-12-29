import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { expect, inject, it } from 'vitest'

it('runs with a BOARD_HOME of its own in the suite’s temporary home, not ~/.aidp', () => {
  const home = process.env.BOARD_HOME
  const suiteHome = inject('suiteHome')
  expect(home).toBeDefined()
  expect(suiteHome).toBeDefined()
  const inside = relative(suiteHome, home!)
  expect(inside).not.toBe('')
  expect(inside.startsWith('..') || isAbsolute(inside)).toBe(false)
  expect(home).not.toBe(join(homedir(), '.aidp'))
})
