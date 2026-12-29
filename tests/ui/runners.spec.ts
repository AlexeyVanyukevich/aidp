import type { Locator, Page } from '@playwright/test'
import { expect, runnerAccounts, test } from './fixtures'
import {
  appUrl,
  asRunner,
  expectAccessible,
  hostedSession,
  queuedDelivery,
  runtime,
  signInByKeyboard,
  tabTo,
} from './helpers'

const TRUST =
  'A runner runs the setup and test commands of the projects it serves, on your machine. Any member of those projects can change those commands, so register a runner only for projects whose members you trust.'

const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', { name, exact: true })
const list = (page: Page) => page.getByRole('list', { name: 'Your runners' })
const row = (page: Page, name: string) =>
  list(page)
    .getByRole('listitem')
    .filter({ has: button(page, `Edit ${name}`) })

async function press(page: Page, target: Locator) {
  await tabTo(page, target)
  await page.keyboard.press('Enter')
}

/** A message in a status region, so that it is announced and not merely shown. */
const announced = (page: Page, message: string) =>
  page.getByRole('status').filter({ hasText: message })

/** Adds a runner by keyboard and answers the key the panel shows. */
async function addRunner(page: Page, name: string): Promise<string> {
  await tabTo(page, page.getByRole('textbox', { name: 'Name' }))
  await page.keyboard.type(name)
  await page.keyboard.press('Enter')
  const heading = page.getByRole('heading', { name: `Key of ${name}` })
  await expect(heading).toBeFocused()
  const lines = await page.getByText(/RUNNER_KEY=/).innerText()
  return /RUNNER_KEY=(\S+)/.exec(lines)![1]!
}

/** The key panel's lines: both variables of the `.env`, then the command. */
async function expectKeyLines(page: Page, boardUrl: string, key: string) {
  const lines = await page.getByText(/RUNNER_KEY=/).innerText()
  expect(lines.trim().split(/\r?\n/)).toEqual([
    `BOARD_URL=${boardUrl}`,
    `RUNNER_KEY=${key}`,
    './run runner',
  ])
}

test('a hosted user adds, copies, edits and removes a runner by keyboard', async ({
  page,
  context,
  hostedServer,
}) => {
  void hostedServer
  const keeper = runnerAccounts.keeper!
  const { baseURL } = runtime().hosted
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
  await signInByKeyboard(page, keeper)

  await press(page, page.getByRole('link', { name: 'Runners' }))
  await expect(page.getByRole('heading', { level: 1, name: 'Runners' })).toBeFocused()
  await expect(
    page.getByText('You have no runners. Without one, your runs on this board wait.'),
  ).toBeVisible()
  await expect(page.getByText(TRUST)).toBeVisible()
  await expectAccessible(page)

  const key = await addRunner(page, 'laptop')
  await expect(announced(page, 'laptop was added. Its key is shown once.')).toBeVisible()
  await expectKeyLines(page, baseURL, key)
  await expectAccessible(page)
  await press(page, button(page, 'Copy'))
  await expect(announced(page, 'The two lines are copied.')).toBeVisible()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied.replaceAll('\r\n', '\n')).toBe(`BOARD_URL=${baseURL}\nRUNNER_KEY=${key}`)
  await press(page, button(page, 'Done'))
  await expect(page.getByRole('textbox', { name: 'Name' })).toBeFocused()

  await page.reload()
  await expect(row(page, 'laptop')).toContainText('Never connected')
  await expect(page.getByText(key)).toHaveCount(0)
  await asRunner(key, 'heartbeat')
  await page.reload()
  await expect(row(page, 'laptop')).toContainText('Connected')
  await expectAccessible(page)

  // A name already used, ignoring case: the field says so, keeps focus and nothing is added.
  const name = page.getByRole('textbox', { name: 'Name' })
  await tabTo(page, name)
  await page.keyboard.type('LAPTOP')
  await page.keyboard.press('Enter')
  await expect(name).toHaveAttribute('aria-invalid', 'true')
  await expect(name).toHaveAccessibleDescription('You already have a runner with that name.')
  await expect(name).toBeFocused()
  await expect(list(page).getByRole('listitem')).toHaveCount(1)
  await expectAccessible(page)

  // A clipboard that refuses, on a second runner.
  await page.reload()
  const desktopKey = await addRunner(page, 'desktop')
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('refused'))
  })
  await press(page, button(page, 'Copy'))
  const refused = 'The lines could not be copied. Select them and copy them by hand.'
  await expect(announced(page, refused)).toBeVisible()
  await expectKeyLines(page, baseURL, desktopKey)
  await expectAccessible(page)
  await press(page, button(page, 'Done'))

  // A refused edit: the message is on its field, and the row's form stays with what was typed.
  await press(page, button(page, 'Edit desktop'))
  const edited = list(page).getByRole('textbox', { name: 'Name' })
  await expect(edited).toBeFocused()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type('Laptop')
  await page.keyboard.press('Enter')
  await expect(edited).toHaveAccessibleDescription('You already have a runner with that name.')
  await expect(edited).toBeFocused()
  await expect(edited).toHaveValue('Laptop')
  await expectAccessible(page)
  await press(page, button(list(page), 'Cancel'))
  await expect(button(page, 'Edit desktop')).toBeFocused()

  // `laptop` now holds a run.
  const session = await hostedSession(keeper)
  await queuedDelivery(session, keeper.key, 'Held by the laptop')
  await session.dispose()
  expect(await asRunner(key, 'claim')).not.toEqual({ work: null })
  await page.reload()
  await expect(row(page, 'laptop')).toContainText('1 unfinished run')

  await press(page, button(page, 'Edit laptop'))
  await tabTo(page, list(page).getByRole('radio', { name: 'All my projects' }))
  await page.keyboard.press('ArrowDown')
  await tabTo(page, list(page).getByRole('checkbox', { name: /^RUNX:/ }))
  await page.keyboard.press('Space')
  await expectAccessible(page)
  await press(page, button(list(page), 'Save'))
  await expect(button(page, 'Edit laptop')).toBeFocused()
  await expect(row(page, 'laptop')).toContainText('RUNX')

  await press(page, button(page, 'Remove laptop'))
  const dialog = page.getByRole('dialog', { name: 'Remove runner laptop?' })
  await expect(
    dialog.getByText(
      '1 unfinished run it holds will fail. Work not pushed stays only on that machine.',
    ),
  ).toBeVisible()
  await expectAccessible(page)
  await press(page, button(dialog, 'Cancel'))
  await expect(button(page, 'Remove laptop')).toBeFocused()

  await page.keyboard.press('Enter')
  await press(page, button(dialog, 'Remove runner'))
  await expect(dialog).toHaveCount(0)
  await expect(button(page, 'Edit laptop')).toHaveCount(0)
  await expect(list(page)).toBeFocused()
  await expect(announced(page, 'laptop was removed.')).toBeVisible()
  await expectAccessible(page)
})

test('a local board offers no Runners page', async ({ page }) => {
  await page.goto(appUrl('/'))
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Runners' })).toHaveCount(0)
})

test('a runner’s untested-Claude switch is saved by keyboard, and a failed save puts it back', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const keeper = runnerAccounts.aidp!
  await signInByKeyboard(page, keeper)
  await press(page, page.getByRole('link', { name: 'Runners' }))
  await addRunner(page, 'switchy')
  await press(page, button(page, 'Done'))
  const box = page.getByRole('checkbox', {
    name: 'Allow an untested Claude Code on switchy',
  })
  await page.route('**/api/runners/*', (route) =>
    route.request().method() === 'PATCH' ? route.abort() : route.continue(),
  )
  await tabTo(page, box)
  await page.keyboard.press('Space')
  const alert = page
    .getByRole('alert')
    .filter({ hasText: 'switchy: the change could not be saved' })
  await expect(alert).toBeFocused()
  await expect(box).not.toBeChecked()
  await page.unroute('**/api/runners/*')
  await page.reload()
  await expect(box).not.toBeChecked()
  await expectAccessible(page)

  await tabTo(page, box)
  await page.keyboard.press('Space')
  await expect(announced(page, 'Allow an untested Claude Code on switchy: on.')).toBeVisible()
  await expectAccessible(page)
  await page.reload()
  await expect(box).toBeChecked()
})
