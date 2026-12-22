import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import { expectAccessible, runtime, tabTo } from './helpers'

// Runs against the worker's hosted server (the `hostedServer` fixture), on a database of its own.
const hosted = () => runtime().hosted

const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })

async function expectFocusOnHeading(page: Page, name: string) {
  await expect(heading(page, name)).toBeFocused()
}

/** Types into a field the keyboard reached, then moves on. */
async function typeInto(page: Page, label: string, text: string) {
  const field = page.getByLabel(label, { exact: true })
  await tabTo(page, field)
  await page.keyboard.type(text)
}

async function signInWithKeyboard(page: Page, email: string, password: string) {
  await typeInto(page, 'Email', email)
  await typeInto(page, 'Password', password)
  await page.keyboard.press('Enter')
}

test('a person signs in, changes the one-time password, sees only their projects and signs out', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const { baseURL, key, first, second } = hosted()
  await page.goto(`${baseURL}/`)

  await expect(heading(page, 'Sign in')).toBeVisible()
  await expectAccessible(page)

  await signInWithKeyboard(page, first.email, first.password)
  await expect(heading(page, 'Change your password')).toBeVisible()
  await expectFocusOnHeading(page, 'Change your password')
  // The restricted session's 401s must not send the person back to the sign-in screen.
  await page.waitForTimeout(1_500)
  await expect(heading(page, 'Change your password')).toBeVisible()
  await expectAccessible(page)

  const next = 'a new long password 1'
  await typeInto(page, 'Current password', first.password)
  await typeInto(page, 'New password', next)
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Projects')).toBeVisible()
  await expectFocusOnHeading(page, 'Projects')
  await expect(page.getByRole('link', { name: `${key} Hosted project` })).toBeVisible()
  await expectAccessible(page)

  await tabTo(page, page.getByRole('button', { name: 'Sign out' }))
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Sign in')).toBeVisible()
  await expectFocusOnHeading(page, 'Sign in')
  await expectAccessible(page)

  await signInWithKeyboard(page, second.email, second.password)
  await expect(heading(page, 'Change your password')).toBeVisible()
  await typeInto(page, 'Current password', second.password)
  await typeInto(page, 'New password', 'another long password 2')
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Projects')).toBeVisible()
  await expectFocusOnHeading(page, 'Projects')
  await expect(page.getByRole('link', { name: `${key} Hosted project` })).toHaveCount(0)
  await expectAccessible(page)

  await page.goto(`${baseURL}/p/${key}`)
  await expect(page.getByText('This board could not be loaded.')).toBeVisible()
  await expectAccessible(page)
})
