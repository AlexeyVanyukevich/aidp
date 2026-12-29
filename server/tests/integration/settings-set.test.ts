import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { SettingRefused, setBoardSetting } from '../../src/modules/settings/settings-set.js'
import { readBoardSettings } from '../../src/modules/settings/settings.repository.js'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'
import { seedProject } from './fixtures.js'

beforeEach(resetDb)
afterAll(closeTestDb)

describe('the settings script (AC4)', () => {
  it.each([
    {
      name: 'context-ceiling-tokens',
      value: '90000',
      field: 'context_ceiling_tokens',
      stored: 90000,
    },
    { name: 'resume-at-reset', value: 'true', field: 'resume_at_reset', stored: true },
    { name: 'board-project', value: 'none', field: 'board_project_key', stored: null },
  ] as const)('stores $name $value and says so', async ({ name, value, field, stored }) => {
    const line = await setBoardSetting(getTestDb(), name, value)
    expect(line).toContain(name)
    expect((await readBoardSettings(getTestDb()))[field]).toBe(stored)
  })

  it('stores a project key that exists', async () => {
    await seedProject(getTestDb(), { key: 'PAY' })
    await setBoardSetting(getTestDb(), 'board-project', 'PAY')
    expect((await readBoardSettings(getTestDb())).board_project_key).toBe('PAY')
  })

  it.each([
    { name: 'context-ceiling-tokens', value: '0' },
    { name: 'context-ceiling-tokens', value: '1.5' },
    { name: 'resume-at-reset', value: 'yes' },
    { name: 'board-project', value: 'NOPE' },
    { name: 'unknown-name', value: '1' },
    { name: 'board-project', value: undefined },
  ])('refuses $name $value in one line and stores nothing', async ({ name, value }) => {
    const before = await readBoardSettings(getTestDb())
    const error = await setBoardSetting(getTestDb(), name, value).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SettingRefused)
    expect((error as Error).message).not.toContain('\n')
    expect(await readBoardSettings(getTestDb())).toEqual(before)
  })
})
