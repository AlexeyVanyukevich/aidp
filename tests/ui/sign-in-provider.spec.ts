import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import { providerPublished } from './fake-oidc'
import { expectAccessible, tabTo } from './helpers'

// Runs against the worker's provider server (the `providerServer` fixture): a hosted board whose
// only way in is an OpenID Connect or a GitHub sign-in, both served by a fake on a local port.
const provider = () => {
  const runtime = providerPublished.runtime
  if (runtime === undefined) throw new Error('List `providerServer` in the test')
  return runtime
}

const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })

async function signInByKeyboard(page: Page, button: string) {
  await tabTo(page, page.getByRole('button', { name: button }))
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Projects')).toBeVisible()
  await expect(heading(page, 'Projects')).toBeFocused()
  expect(new URL(page.url()).search).toBe('')
}

async function signOutByKeyboard(page: Page) {
  await tabTo(page, page.getByRole('button', { name: 'Sign out' }))
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Sign in')).toBeVisible()
}

test('a person signs in with each provider by keyboard, and sees the refusal and the invitation page', async ({
  page,
  providerServer,
}) => {
  void providerServer
  const { baseURL, key } = provider()
  await page.goto(`${baseURL}/`)

  await expect(heading(page, 'Sign in')).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sign in with OpenID Connect' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible()
  await expectAccessible(page)

  await signInByKeyboard(page, 'Sign in with OpenID Connect')
  await expect(page.getByRole('link', { name: `${key} Provider project` })).toBeVisible()
  await expectAccessible(page)

  // A hosted board makes projects from their GitHub repository: no choice of where it lives.
  await expect(page.getByRole('radiogroup', { name: 'Where the repository lives' })).toHaveCount(0)
  await expect(
    page.getByRole('radiogroup', { name: `Where the repository of ${key} lives` }),
  ).toHaveCount(0)
  await expect(page.getByRole('button', { name: `Edit repository path of ${key}` })).toHaveCount(0)
  await expectAccessible(page)

  await signOutByKeyboard(page)
  await signInByKeyboard(page, 'Sign in with GitHub')
  await signOutByKeyboard(page)

  // Signed out, so the gate shows the sign-in screen again.
  await page.goto(`${baseURL}/?sign_in=failed`)
  await expect(heading(page, 'Sign in')).toBeFocused()
  await expect(page.getByText('That account cannot sign in here.')).toBeVisible()
  expect(new URL(page.url()).search).toBe('')
  await expectAccessible(page)

  await page.goto(`${baseURL}/invite#some-invitation-token`)
  await expect(page.getByRole('button', { name: 'Sign in with OpenID Connect' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await expectAccessible(page)
})
