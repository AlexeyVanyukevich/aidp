import type { Route } from '@playwright/test'
import { expect, runnerAccounts, test } from './fixtures'
import {
  expectAccessible,
  focusInDialog,
  hostedSession,
  queuedDelivery,
  signInByKeyboard,
  tabTo,
} from './helpers'

test('an owner removes a member by keyboard, told how many runs fail', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const { boss, leaver } = runnerAccounts as Required<typeof runnerAccounts>
  const session = await hostedSession(leaver)
  await queuedDelivery(session, leaver.key, 'Left behind')
  await session.dispose()
  await signInByKeyboard(page, boss)
  for (const link of [`${boss.key} Project ${boss.key}`, `Settings of ${boss.key}`]) {
    await tabTo(page, page.getByRole('link', { name: link }))
    await page.keyboard.press('Enter')
  }
  const remove = page.getByRole('button', { name: `Remove ${leaver.email}` })
  const dialog = page.getByRole('dialog', { name: `Remove ${leaver.email}?` })
  const confirm = dialog.getByRole('button', { name: 'Remove member' })
  await expect(remove).toBeVisible()

  // The count held, then failed: nothing can be confirmed either way.
  const held: Route[] = []
  await page.route('**/unfinished-runs', (route) => {
    held.push(route)
  })
  await tabTo(page, remove)
  await page.keyboard.press('Enter')
  await expect(dialog.getByText('Counting their unfinished runs')).toBeVisible()
  await expect(confirm).toBeDisabled()
  await expectAccessible(page)
  await expect.poll(() => held.length).toBe(1)
  await held[0]!.fulfill({ status: 500, json: { error: 'internal', message: 'no' } })
  await expect(dialog.getByText(/could not be counted/)).toBeVisible()
  await expect(confirm).toBeDisabled()
  await expectAccessible(page)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(remove).toBeFocused()
  await page.unroute('**/unfinished-runs')

  await page.keyboard.press('Enter')
  await expect(
    dialog.getByText(
      `1 unfinished run they started in ${boss.key} will fail. Work not pushed is lost.`,
    ),
  ).toBeVisible()
  expect(await focusInDialog(page)).toBe(true)
  await expectAccessible(page)
  await tabTo(page, dialog.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  await expect(remove).toBeFocused()

  await page.keyboard.press('Enter')
  await tabTo(page, confirm)
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(remove).toHaveCount(0)
  await expect(page.getByRole('list', { name: 'Members' })).toBeFocused()
  await expect(
    page.getByRole('status').filter({ hasText: `${leaver.email} was removed.` }),
  ).toHaveText(`${leaver.email} was removed. 1 unfinished run failed.`)
  await expectAccessible(page)
})
