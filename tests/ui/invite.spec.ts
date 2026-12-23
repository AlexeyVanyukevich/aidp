import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import { expectAccessible, runtime, tabTo } from './helpers'

// Runs against the worker's hosted server, as its project owner whose password no journey changes.
const hosted = () => runtime().hosted

const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })

async function typeInto(page: Page, label: string, text: string) {
  const field = page.getByLabel(label, { exact: true })
  await tabTo(page, field)
  await page.keyboard.type(text)
}

async function pressButton(page: Page, name: string) {
  await tabTo(page, page.getByRole('button', { name }))
  await page.keyboard.press('Enter')
}

async function signInAsOwner(page: Page) {
  const { baseURL, owner } = hosted()
  await page.goto(`${baseURL}/`)
  await expect(heading(page, 'Sign in')).toBeVisible()
  await typeInto(page, 'Email', owner.email)
  await typeInto(page, 'Password', owner.password)
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Projects')).toBeVisible()
}

/** Opens the owner's project settings by keyboard, from the Projects page. */
async function openSettings(page: Page) {
  const { owner } = hosted()
  await tabTo(page, page.getByRole('link', { name: `${owner.key} ${owner.name}` }))
  await page.keyboard.press('Enter')
  await tabTo(page, page.getByRole('link', { name: `Settings of ${owner.key}` }))
  await page.keyboard.press('Enter')
  await expect(heading(page, `${owner.key} settings`)).toBeVisible()
}

/** A new address for every attempt, so a retry never meets an account the last attempt made. */
const freshEmail = () => `guest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`

async function createLink(page: Page, email: string): Promise<string> {
  await typeInto(page, 'Email of the person to invite', email)
  await pressButton(page, 'Create invitation link')
  const field = page.getByLabel('Invitation link', { exact: true })
  await expect(field).toBeVisible()
  const link = await field.inputValue()
  expect(link).toMatch(/\/invite#[\w-]+$/)
  return link
}

test('an owner invites a person, who sets a password and joins the project', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const { baseURL, owner } = hosted()
  const email = freshEmail()
  await signInAsOwner(page)
  await openSettings(page)
  await expectAccessible(page)

  const link = await createLink(page, email)
  await expect(page.getByText(`Invitation link for ${email} created`)).toBeVisible()
  await expect(page.getByRole('button', { name: `Revoke ${email}` })).toBeVisible()
  await expectAccessible(page)
  // The token is in the fragment only.
  expect(new URL(link).search).toBe('')
  expect(new URL(link).pathname).toBe('/invite')

  await pressButton(page, 'Sign out')
  await expect(heading(page, 'Sign in')).toBeVisible()

  await page.goto(link)
  await expect(heading(page, 'Join the board')).toBeVisible()
  await expectAccessible(page)
  await typeInto(page, 'Password', 'a joined long password')
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Projects')).toBeVisible()
  await expect(heading(page, 'Projects')).toBeFocused()
  expect(new URL(page.url()).pathname).toBe('/')
  expect(page.url()).not.toContain('#')
  await expect(page.getByRole('link', { name: `${owner.key} ${owner.name}` })).toBeVisible()
  await expectAccessible(page)

  // A second visit to the same link is refused.
  await pressButton(page, 'Sign out')
  await expect(heading(page, 'Sign in')).toBeVisible()
  await page.goto(link)
  await expect(heading(page, 'Join the board')).toBeVisible()
  await typeInto(page, 'Password', 'a joined long password')
  await page.keyboard.press('Enter')
  await expect(page.getByText('This invitation link is not valid or has expired.')).toBeVisible()
  await expectAccessible(page)

  // The owner sees the person as a member.
  await page.goto(`${baseURL}/`)
  await typeInto(page, 'Email', owner.email)
  await typeInto(page, 'Password', owner.password)
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Projects')).toBeVisible()
  await openSettings(page)
  await expect(page.getByText(`${email} (member)`)).toBeVisible()
  await expect(page.getByRole('button', { name: `Revoke ${email}` })).toHaveCount(0)
})

test('a revoked invitation disappears from the list and its link no longer works', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const email = freshEmail()
  await signInAsOwner(page)
  await openSettings(page)
  const link = await createLink(page, email)
  await pressButton(page, `Revoke ${email}`)
  await expect(page.getByRole('button', { name: `Revoke ${email}` })).toHaveCount(0)
  await expectAccessible(page)

  await pressButton(page, 'Sign out')
  await expect(heading(page, 'Sign in')).toBeVisible()
  await page.goto(link)
  await expect(heading(page, 'Join the board')).toBeVisible()
  await typeInto(page, 'Password', 'a joined long password')
  await page.keyboard.press('Enter')
  await expect(page.getByText('This invitation link is not valid or has expired.')).toBeVisible()
})
