import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, inject, it } from 'vitest'

it('runs with a BOARD_HOME of its own inside the suite’s temporary home, not the owner’s ~/.aidp', () => {
  const home = process.env.BOARD_HOME
  const suiteHome = inject('suiteHome')
  expect(home).toBeDefined()
  expect(dirname(home!)).toBe(suiteHome)
  expect(home).not.toBe(suiteHome)
  expect(home).not.toBe(join(homedir(), '.aidp'))
})
