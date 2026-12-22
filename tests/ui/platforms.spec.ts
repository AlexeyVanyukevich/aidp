import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import type { APIRequestContext, Page } from '@playwright/test'
import { appUrl, expectAccessible, tabTo } from './helpers'

/** A project with one unmarked Backlog card, which the runner leaves alone. */
async function seeded(request: APIRequestContext) {
  const path = mkdtempSync(join(tmpdir(), 'platforms-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'config', 'core.autocrlf', 'false'])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/platforms.git'])
  const key = `P${Math.random().toString(36).slice(2, 8).toUpperCase()}`
  const registered = await request.post(appUrl('/api/projects'), {
    data: {
      key,
      name: 'Platforms',
      repo_path: path,
      github_repo: 'owner/platforms',
      base_branch: 'main',
    },
  })
  expect(registered.ok()).toBe(true)
  const task = (await (
    await request.post(appUrl(`/api/projects/${key}/tasks`), { data: { title: 'Sign it' } })
  ).json()) as { id: string; key: string }
  return { key, task: task.id, taskKey: task.key }
}

const group = (page: Page) => page.getByRole('group', { name: 'Platforms' })
const box = (page: Page, name: string) => group(page).getByRole('checkbox', { name })
const stored = async (request: APIRequestContext, task: string) =>
  ((await (await request.get(appUrl(`/api/tasks/${task}`))).json()) as { platforms: string[] })
    .platforms

test('a platform is marked and unmarked on the card, and shows on the board', async ({
  page,
  request,
}) => {
  const { key, task, taskKey } = await seeded(request)
  await page.goto(appUrl(`/p/${key}/${task}`))
  await expect(group(page)).toBeVisible({ timeout: 15_000 })
  await box(page, 'Windows').check()
  await expect(
    page.getByRole('status').filter({ hasText: `${taskKey} is marked Windows.` }),
  ).toBeVisible()

  await page.reload()
  await expect(box(page, 'Windows')).toBeChecked()
  await expectAccessible(page)

  await page.goto(appUrl(`/p/${key}`))
  await expect(page.getByRole('link', { name: new RegExp(`${taskKey}\\b.*Windows`) })).toBeVisible()
  await expectAccessible(page)

  await page.goto(appUrl(`/p/${key}/${task}`))
  await box(page, 'Windows').uncheck()
  await expect(
    page.getByRole('status').filter({ hasText: `${taskKey} is not marked for a platform.` }),
  ).toBeVisible()
})

test('a platform is checked from the keyboard, focus staying on its checkbox', async ({
  page,
  request,
}) => {
  const { key, task, taskKey } = await seeded(request)
  await page.goto(appUrl(`/p/${key}/${task}`))
  await expect(group(page)).toBeVisible({ timeout: 15_000 })
  const macos = box(page, 'macOS')
  await tabTo(page, macos)
  await page.keyboard.press('Space')
  await expect(macos).toBeChecked()
  await expect(
    page.getByRole('status').filter({ hasText: `${taskKey} is marked macOS.` }),
  ).toBeVisible()
  await expect(macos).toBeFocused()
  await expect.poll(() => stored(request, task)).toEqual(['macos'])
  await expectAccessible(page)
})

test('a Done task can still be marked', async ({ page, request }) => {
  const { key, task } = await seeded(request)
  expect(
    (await request.patch(appUrl(`/api/tasks/${task}`), { data: { state: 'done' } })).ok(),
  ).toBe(true)
  await page.goto(appUrl(`/p/${key}/${task}`))
  await expect(group(page)).toBeVisible({ timeout: 15_000 })
  for (const name of ['Windows', 'macOS', 'Ubuntu']) await expect(box(page, name)).toBeEnabled()
  await expectAccessible(page)
})

test('a change made while an earlier save is in flight keeps both', async ({ page, request }) => {
  const { key, task } = await seeded(request)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let patches = 0
  let answered = 0
  page.on('response', (response) => {
    const sent = response.request()
    if (sent.method() === 'PATCH' && sent.url().endsWith(`/api/tasks/${task}`)) answered += 1
  })
  await page.route(`**/api/tasks/${task}`, async (route) => {
    if (route.request().method() === 'PATCH' && ++patches === 1) await gate
    await route.continue()
  })
  await page.goto(appUrl(`/p/${key}/${task}`))
  await expect(group(page)).toBeVisible({ timeout: 15_000 })
  await box(page, 'Windows').check()
  await expect.poll(() => patches).toBe(1)
  await box(page, 'macOS').check()
  release()
  // Both saves must have been answered: before the held one lands, the set can look right.
  await expect.poll(() => answered).toBe(2)
  await expect.poll(() => stored(request, task)).toEqual(['windows', 'macos'])
  await expect(box(page, 'Windows')).toBeChecked()
  await expect(box(page, 'macOS')).toBeChecked()
  await expectAccessible(page)
})

test('a failed save is reported and the saved platforms show again', async ({ page, request }) => {
  const { key, task } = await seeded(request)
  await page.route(`**/api/tasks/${task}`, (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'internal_error', message: 'x' }),
        })
      : route.continue(),
  )
  await page.goto(appUrl(`/p/${key}/${task}`))
  await expect(group(page)).toBeVisible({ timeout: 15_000 })
  await box(page, 'Ubuntu').click()
  await expect(
    page.getByRole('alert').filter({ hasText: 'That did not work. Try again.' }),
  ).toBeVisible()
  await expect(box(page, 'Ubuntu')).not.toBeChecked()
  await expectAccessible(page)
})

/** A platform the machine under test is not, and what the card calls that machine. */
const mismatch = (
  {
    darwin: { platform: 'Windows', host: 'macOS' },
    win32: { platform: 'macOS', host: 'Windows' },
    linux: { platform: 'macOS', host: 'Linux' },
  } as Partial<Record<NodeJS.Platform, { platform: string; host: string }>>
)[process.platform]

test('the card says when the board’s machine is not one of the task’s platforms', async ({
  page,
  request,
}) => {
  test.skip(mismatch === undefined, `the board has no name for ${process.platform}`)
  const { platform, host } = mismatch!
  const { key, task } = await seeded(request)
  await page.goto(appUrl(`/p/${key}/${task}`))
  await expect(group(page)).toBeVisible({ timeout: 15_000 })
  const line = page
    .getByRole('status')
    .filter({ hasText: `This task is specific to ${platform}; this board runs on ${host}.` })
  await expect(line).toHaveCount(0)
  await box(page, platform).check()
  await expect(line).toBeVisible()
  await expect(page.getByRole('button', { name: 'Move up' })).toBeEnabled()
  await expectAccessible(page)
  await box(page, platform).uncheck()
  await expect(line).toHaveCount(0)
})
