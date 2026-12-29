import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from './fixtures'
import { appUrl, expectAccessible, focusedText, runtime, tabTo } from './helpers'

/** A project of its own with nothing chosen: a new project starts that way. */
async function newProject(request: APIRequestContext, runLimit = 1): Promise<string> {
  const path = mkdtempSync(join(tmpdir(), 'signin-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/signin.git'])
  const key = `S${Math.random().toString(36).slice(2, 8).toUpperCase()}`
  const made = await request.post(appUrl('/api/projects'), {
    data: {
      key,
      name: 'Sign-in',
      repo_path: path,
      github_repo: 'owner/signin',
      base_branch: 'main',
    },
  })
  expect(made.ok()).toBe(true)
  if (runLimit > 1) {
    const set = await request.patch(appUrl(`/api/projects/${key}`), {
      data: { run_limit: runLimit },
    })
    expect(set.ok()).toBe(true)
  }
  return key
}

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text })
const alerts = (page: Page) => page.getByRole('alert').filter({ hasText: /\S/ })

const TOKEN = 'sk-ant-oat01-journey-distinct-token'

test('accounts are added, replaced and removed by keyboard, and no token is shown', async ({
  page,
  request,
}) => {
  const unique = `Work${Math.random().toString(36).slice(2, 6)}`
  const key = await newProject(request)
  await page.goto(appUrl('/settings'))
  const section = page.getByRole('region', { name: 'Claude accounts' })
  await expect(section).toBeVisible()
  await expectAccessible(page)

  const name = page.getByLabel('Account name', { exact: true })
  const token = page.getByLabel('Token', { exact: true })
  const add = page.getByRole('button', { name: 'Add account' })
  await expect(token).toHaveAttribute('type', 'password')
  await expect(token).toHaveAttribute('autocomplete', 'off')
  await tabTo(page, name)
  await page.keyboard.type(unique)
  await page.keyboard.press('Tab')
  await page.keyboard.type(TOKEN)
  await page.keyboard.press('Enter')
  await expect(said(page, `Account ${unique} added.`)).toBeVisible()
  await expect(section.getByText(unique, { exact: true })).toBeVisible()
  await expect(section).toContainText('Token saved')
  await expect(token).toHaveValue('')
  expect(await page.content()).not.toContain(TOKEN)
  await expectAccessible(page)

  // A second name differing only in case is refused on the name field.
  await name.fill(unique.toLowerCase())
  await token.fill(TOKEN)
  await add.focus()
  await page.keyboard.press('Enter')
  await expect(name).toHaveAttribute('aria-invalid', 'true')
  await expect(name).toBeFocused()
  await expectAccessible(page)

  const fresh = page.getByLabel(`New token for ${unique}`, { exact: true })
  await tabTo(page, fresh)
  await page.keyboard.type('another-distinct-token')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(said(page, `Token of ${unique} replaced.`)).toBeVisible()
  await expect(fresh).toHaveValue('')

  // An account a project uses cannot be removed: an alert takes focus.
  await page.goto(appUrl(`/p/${key}/settings`))
  const choice = page.getByRole('combobox', { name: 'How Claude signs in' })
  await choice.selectOption({ label: `Account: ${unique}` })
  await page.getByRole('button', { name: 'Save sign-in' }).click()
  await expect(said(page, 'Claude sign-in saved.')).toBeVisible()
  await page.goto(appUrl('/settings'))
  const remove = page.getByRole('button', { name: `Remove ${unique}`, exact: true })
  await tabTo(page, remove)
  await page.keyboard.press('Enter')
  await expect(alerts(page)).toContainText(`${unique} is used by`)
  await expect(alerts(page)).toContainText(key)
  await expect(alerts(page)).toBeFocused()
  await expect(section.getByText(unique, { exact: true })).toBeVisible()
  await expectAccessible(page)

  // Unused, it is removed and focus moves to the section's heading.
  const patched = await request.patch(appUrl(`/api/projects/${key}`), {
    data: { claude_signin: 'machine' },
  })
  expect(patched.ok()).toBe(true)
  await page.reload()
  await tabTo(page, page.getByRole('button', { name: `Remove ${unique}`, exact: true }))
  await page.keyboard.press('Enter')
  await expect(said(page, `Account ${unique} removed.`)).toBeVisible()
  expect(await focusedText(page)).toBe('Claude accounts')
  await expectAccessible(page)
})

test('a project chooses how Claude signs in, by keyboard', async ({ page, request }) => {
  const name = `Home${Math.random().toString(36).slice(2, 6)}`
  const added = await request.post(appUrl('/api/claude-accounts'), {
    data: { name, token: TOKEN },
  })
  expect(added.ok()).toBe(true)
  const key = await newProject(request, 2)
  await page.goto(appUrl(`/p/${key}/settings`))
  const choice = page.getByRole('combobox', { name: 'How Claude signs in' })
  const save = page.getByRole('button', { name: 'Save sign-in' })
  await expect(choice.locator('option:checked')).toHaveText('Not chosen')
  await expectAccessible(page)

  await tabTo(page, choice)
  await choice.selectOption({ label: "This machine's Claude login" })
  await expect(page.getByText('An isolated run needs a Claude account.')).toBeVisible()
  // Accounts exist, so the board-Settings link is not offered.
  await expect(page.getByRole('link', { name: "board's Settings page" })).toHaveCount(0)
  await expectAccessible(page)

  await choice.selectOption({ label: `Account: ${name}` })
  await tabTo(page, save)
  await page.keyboard.press('Enter')
  await expect(said(page, 'Claude sign-in saved.')).toBeVisible()
  await expect(save).toBeFocused()
  await expectAccessible(page)

  await page.reload()
  await expect(choice.locator('option:checked')).toHaveText(`Account: ${name}`)
  await expect(choice.getByRole('option', { name: 'Not chosen' })).toHaveCount(0)
})

test('with no account at all the board-Settings link is offered', async ({ page, request }) => {
  const key = await newProject(request, 2)
  // Accounts are board-wide and other journeys add some, so the list is answered empty here.
  await page.route('**/api/claude-accounts', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
      : route.continue(),
  )
  await page.goto(appUrl(`/p/${key}/settings`))
  const choice = page.getByRole('combobox', { name: 'How Claude signs in' })
  await choice.selectOption({ label: "This machine's Claude login" })
  const link = page.getByRole('link', { name: "board's Settings page" })
  await expect(link).toBeVisible()
  await expectAccessible(page)
})

test('a refused save is an alert that takes focus', async ({ page, request }) => {
  const key = await newProject(request)
  const added = await request.post(appUrl('/api/claude-accounts'), {
    data: { name: `Gone${Math.random().toString(36).slice(2, 6)}`, token: TOKEN },
  })
  const account = (await added.json()) as { id: string; name: string }
  await page.goto(appUrl(`/p/${key}/settings`))
  const choice = page.getByRole('combobox', { name: 'How Claude signs in' })
  await choice.selectOption({ label: `Account: ${account.name}` })
  expect((await request.delete(appUrl(`/api/claude-accounts/${account.id}`))).ok()).toBe(true)
  await page.getByRole('button', { name: 'Save sign-in' }).click()
  await expect(alerts(page)).toContainText('How Claude signs in')
  await expect(alerts(page)).toBeFocused()
  await expectAccessible(page)
})

test('a hosted board shows neither section and keeps the token name in Runs', async ({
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

  await page.goto(`${baseURL}/settings`)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Claude accounts' })).toHaveCount(0)
  await page.goto(`${baseURL}/p/${key}/settings`)
  const runs = page.getByRole('region', { name: 'Runs' })
  await expect(runs).toContainText('BOARD_CLAUDE_TOKEN')
  await expect(page.getByRole('heading', { name: 'How Claude signs in' })).toHaveCount(0)
  await expectAccessible(page)
})
