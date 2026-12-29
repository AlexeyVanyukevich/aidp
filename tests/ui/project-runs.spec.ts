import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import type { APIRequestContext } from '@playwright/test'
import { appUrl, expectAccessible, tabTo } from './helpers'

/** A project of its own, so no other journey runs under these settings. */
async function project(request: APIRequestContext): Promise<string> {
  const path = mkdtempSync(join(tmpdir(), 'runs-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'config', 'core.autocrlf', 'false'])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/runs.git'])
  const key = `R${Math.random().toString(36).slice(2, 8).toUpperCase()}`
  const response = await request.post(appUrl('/api/projects'), {
    data: { key, name: 'Runs', repo_path: path, github_repo: 'owner/runs', base_branch: 'main' },
  })
  expect(response.ok()).toBe(true)
  return key
}

test('the run settings are set by keyboard, persist, and a refused name is named', async ({
  page,
  request,
}) => {
  await page.goto(appUrl(`/p/${await project(request)}/settings`))
  const limit = page.getByRole('spinbutton', { name: 'Runs at once' })
  const image = page.getByRole('textbox', { name: 'Container image' })
  const names = page.getByRole('textbox', { name: 'Variables for containers' })
  const save = page.getByRole('button', { name: 'Save run settings' })
  await expect(limit).toHaveValue('1')
  const section = page.getByRole('region', { name: 'Runs' })
  for (const said of [
    'Above 1, each new run is isolated in a Linux container',
    'Docker with Linux containers',
    'a Claude account chosen under How Claude signs in',
    'setup and test commands run on Linux',
  ])
    await expect(section).toContainText(said)
  await expect(section).not.toContainText('BOARD_CLAUDE_TOKEN')
  await expectAccessible(page)

  await tabTo(page, limit)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('3')
  await tabTo(page, image)
  await page.keyboard.type('acme/runner:1')
  await tabTo(page, names)
  await page.keyboard.type('NPM_TOKEN, SENTRY_DSN')
  await tabTo(page, save)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status').filter({ hasText: 'Run settings saved.' })).toBeVisible()
  await expect(save).toBeFocused()
  await expectAccessible(page)

  await page.reload()
  await expect(limit).toHaveValue('3')
  await expect(image).toHaveValue('acme/runner:1')
  await expect(names).toHaveValue('NPM_TOKEN SENTRY_DSN')

  await tabTo(page, names)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('RUNNER_KEY')
  await tabTo(page, save)
  await page.keyboard.press('Enter')
  const alert = page.getByRole('alert').filter({ hasText: 'RUNNER_KEY' })
  await expect(alert).toBeFocused()
  await expectAccessible(page)
})
