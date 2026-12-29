import type { Page } from '@playwright/test'
import { expect, runnerAccounts, test } from './fixtures'
import { appUrl, expectAccessible, runtime, signInByKeyboard, tabTo } from './helpers'

const RESUME = 'Resume a run blocked by a usage limit once the limit resets'

const announced = (page: Page, message: string) =>
  page.getByRole('status').filter({ hasText: message })

test('the owner changes the board settings by keyboard', async ({ page, request }) => {
  const defaults = { resume_at_reset: false, context_ceiling_tokens: 150000 }
  try {
    await page.goto(appUrl('/'))
    await tabTo(page, page.getByRole('link', { name: 'Settings', exact: true }))
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeFocused()
    await expect(page.getByRole('combobox', { name: "The board's own project" })).toBeVisible()
    await expectAccessible(page)

    const ceiling = page.getByRole('spinbutton', { name: 'Context ceiling (tokens)' })
    await tabTo(page, page.getByRole('checkbox', { name: RESUME }))
    await page.keyboard.press('Space')
    await tabTo(page, ceiling)
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type('90000')
    const save = page.getByRole('button', { name: 'Save settings', exact: true })
    await tabTo(page, save)
    await page.keyboard.press('Enter')
    await expect(announced(page, 'Settings saved.')).toBeVisible()
    await expect(save).toBeFocused()
    await expectAccessible(page)

    await page.reload()
    await expect(ceiling).toHaveValue('90000')
    await expect(page.getByRole('checkbox', { name: RESUME })).toBeChecked()

    await tabTo(page, ceiling)
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type('0')
    await tabTo(page, save)
    await page.keyboard.press('Enter')
    const alert = page.getByRole('alert').filter({ hasText: 'Context ceiling:' })
    await expect(alert).toBeFocused()
    await expect(alert).toContainText('a whole number above 0')
    await expect(ceiling).toHaveValue('0')
    await expectAccessible(page)
  } finally {
    await request.patch(appUrl('/api/settings'), { data: defaults })
  }
})

test('a stored project key that names no project is shown as its own option', async ({
  page,
  request,
}) => {
  // The default key, `AIDP`, names no project of the local board.
  const stored = (await (await request.get(appUrl('/api/settings'))).json()) as {
    board_project_key: string | null
  }
  const projects = (await (await request.get(appUrl('/api/projects'))).json()) as { key: string }[]
  test.skip(
    stored.board_project_key === null || projects.some((p) => p.key === stored.board_project_key),
  )
  await page.goto(appUrl('/settings'))
  const select = page.getByRole('combobox', { name: "The board's own project" })
  await expect(select).toHaveValue(stored.board_project_key!)
  await expect(select.getByRole('option', { selected: true })).toHaveText(
    `${stored.board_project_key} (no such project)`,
  )
})

test('a member of the board’s own project sees the values as text', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  await signInByKeyboard(page, runnerAccounts.aidp!)
  await page.goto(`${runtime().hosted.baseURL}/settings`)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  const values = page.getByRole('definition').filter({ hasText: /^AIDP$/ })
  await expect(values).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Save settings' })).toHaveCount(0)
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  await expect(page.getByText('./run settings:set')).toBeVisible()
  await expect(page.getByText('Runners page')).toBeVisible()
  await expectAccessible(page)
})

test('a user outside the board’s own project is told only that one is set', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  await signInByKeyboard(page, runtime().hosted.third)
  await page.goto(`${runtime().hosted.baseURL}/settings`)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('definition').filter({ hasText: /^Set$/ })).toHaveCount(1)
  await expect(page.locator('body')).not.toContainText('AIDP')
  await expect(page.getByRole('button', { name: 'Save settings' })).toHaveCount(0)
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  await expectAccessible(page)
})
