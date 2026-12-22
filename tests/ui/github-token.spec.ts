import type { APIRequestContext, Page } from '@playwright/test'
import { GOOD_TOKEN } from './fake-github'
import { expect, test } from './fixtures'
import { appUrl, expectAccessible, registerProject, runtime, tabTo } from './helpers'

/** A project of its own: a saved token would change how any other journey reaches GitHub. */
const project = () => ({
  key: 'TOK',
  name: 'Tokens',
  path: runtime().tokenPath,
  repo: 'owner/tokens',
})

const saved = async (request: APIRequestContext) =>
  (
    (await (await request.get(appUrl('/api/projects'))).json()) as {
      key: string
      has_github_token: boolean
    }[]
  ).find((p) => p.key === 'TOK')?.has_github_token

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text })

test('a refused token is kept nowhere; an accepted one is saved and removed, by keyboard', async ({
  page,
  request,
}) => {
  await registerProject(request, project())
  await page.goto(appUrl('/p/TOK/settings'))
  await expect(page.getByRole('heading', { level: 2, name: 'GitHub token' })).toBeVisible()
  await expect(page.getByText('No token is saved.')).toBeVisible()
  await expectAccessible(page)

  const field = page.getByLabel('GitHub token', { exact: true })
  const save = page.getByRole('button', { name: 'Save token' })
  const remove = page.getByRole('button', { name: 'Remove token' })
  await expect(field).toHaveAttribute('type', 'password')

  await tabTo(page, field)
  await page.keyboard.type('ghp_refused')
  await page.keyboard.press('Enter')
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription('GitHub refused this token for the repository.')
  await expect(field).toBeFocused()
  await expect(said(page, 'GitHub refused this token for the repository.')).toHaveCount(1)
  expect(await saved(request)).toBe(false)
  await expectAccessible(page)

  await field.fill('')
  await page.keyboard.type(GOOD_TOKEN)
  await page.keyboard.press('Tab')
  await expect(save).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(said(page, 'GitHub token saved.')).toBeVisible()
  await expect(page.getByText('A token is saved.')).toBeVisible()
  await expect(field).toHaveValue('')
  await expect(field).not.toHaveAttribute('aria-invalid', 'true')
  await expect(save).toBeFocused()
  expect(await saved(request)).toBe(true)
  await expectAccessible(page)

  await page.keyboard.press('Tab')
  await expect(remove).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(said(page, 'GitHub token removed.')).toBeVisible()
  await expect(page.getByText('No token is saved.')).toBeVisible()
  await expect(remove).toBeFocused()
  expect(await saved(request)).toBe(false)
  await expectAccessible(page)
})

test('a hosted member who is not the owner reads whether a token is saved, and no more', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const { baseURL, key, third } = runtime().hosted
  await page.goto(`${baseURL}/`)
  await page.getByLabel('Email', { exact: true }).fill(third.email)
  await page.getByLabel('Password', { exact: true }).fill(third.password)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()

  await page.goto(`${baseURL}/p/${key}/settings`)
  await expect(page.getByRole('heading', { level: 2, name: 'GitHub token' })).toBeVisible()
  await expect(page.getByText('No token is saved.')).toBeVisible()
  // The members list is what says who the owner is: wait for it before looking for controls.
  await expect(page.getByText('third@example.com').first()).toBeVisible()
  await expect(page.getByLabel('GitHub token', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Save token' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Remove token' })).toHaveCount(0)
  await expectAccessible(page)
})
