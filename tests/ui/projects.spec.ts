import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import { appUrl, chooseOwnClone, expectAccessible, runtime, tabTo } from './helpers'

/** A repository of its own, so this journey registers a project no other journey uses. */
function repository(name = 'setup'): string {
  const path = mkdtempSync(join(tmpdir(), 'setup-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'config', 'core.autocrlf', 'false'])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', `git@github.com:owner/${name}.git`])
  return path
}

test('a project’s setup command is registered, edited and cleared on the Projects page', async ({
  page,
}) => {
  await page.goto(appUrl('/'))
  await chooseOwnClone(page)
  const fields: [string, string][] = [
    ['Key', 'SET'],
    ['Name', 'Setup'],
    ['Repository path', repository()],
    ['GitHub repository', 'owner/setup'],
    ['Base branch', 'main'],
    ['Setup command', 'true'],
  ]
  for (const [name, value] of fields)
    await page.getByRole('textbox', { name, exact: true }).fill(value)
  await page.getByRole('button', { name: 'Register' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'SET registered.' })).toBeVisible()

  const item = page.getByRole('listitem').filter({ hasText: 'SET Setup' })
  await expect(item).toContainText('Setup command: true')

  await item.getByRole('button', { name: 'Edit setup command of SET' }).click()
  const field = item.getByRole('textbox', { name: 'Setup command of SET' })
  await expect(field).toBeFocused()

  // A command that does not resolve is refused on the field, which keeps the focus.
  await field.fill('no-such-tool-anywhere')
  await item.getByRole('button', { name: 'Save' }).click()
  await expect(field).toBeFocused()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(/does not run in that repository/)
  await expectAccessible(page)

  await field.fill('echo installed')
  await item.getByRole('button', { name: 'Save' }).click()
  await expect(item).toContainText('Setup command: echo installed')

  await item.getByRole('button', { name: 'Edit setup command of SET' }).click()
  await item.getByRole('textbox', { name: 'Setup command of SET' }).fill('')
  await item.getByRole('button', { name: 'Save' }).click()
  await expect(item).toContainText('No setup command')
})

test('registering offers no test command, and shows the default one', async ({ page }) => {
  const key = `T${Math.random().toString(36).slice(2, 8).toUpperCase()}`
  await page.goto(appUrl('/'))
  await expect(page.getByRole('textbox', { name: 'Test command' })).toHaveCount(0)
  await chooseOwnClone(page)
  const fields: [string, string][] = [
    ['Key', key],
    ['Name', 'Tested'],
    ['Repository path', repository()],
    ['GitHub repository', 'owner/setup'],
    ['Base branch', 'main'],
  ]
  for (const [name, value] of fields)
    await page.getByRole('textbox', { name, exact: true }).fill(value)
  await page.getByRole('button', { name: 'Register' }).click()
  await expect(
    page.getByRole('status').filter({
      hasText: `${key} registered. It tests with npm test; change that in its settings.`,
    }),
  ).toBeVisible()
  const item = page.getByRole('listitem').filter({ hasText: `${key} Tested` })
  await expect(item).toContainText('Default test command: tests (npm test)')
  await expect(item.getByRole('button', { name: `Edit test command of ${key}` })).toHaveCount(0)
  await expect(item.getByRole('button', { name: `Edit setup command of ${key}` })).toBeVisible()
  await expectAccessible(page)
})

/** A folder that is not a git repository. */
function plainFolder(): string {
  return mkdtempSync(join(tmpdir(), 'plain-folder-'))
}

/** Registers a project at `path` through the page, by the keyboard, and waits for it. */
async function registerByKeyboard(page: Page, key: string, path: string): Promise<void> {
  // The form keeps its choice after a registration: only the first one starts on the board's clone.
  const chosen = page
    .getByRole('radiogroup', { name: 'Where the repository lives' })
    .getByRole('radio', { checked: true })
  await tabTo(page, chosen)
  if ((await chosen.inputValue()) === 'kept') await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('radio', { name: 'A clone I keep on this machine' })).toBeChecked()
  const fields: [string, string][] = [
    ['Key', key],
    ['Name', `Moved ${key}`],
    ['Repository path', path],
    ['GitHub repository', 'owner/setup'],
    ['Base branch', 'main'],
  ]
  for (const [name, value] of fields) {
    await tabTo(page, page.getByRole('textbox', { name, exact: true }))
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(value)
  }
  await tabTo(page, page.getByRole('button', { name: 'Register' }))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status').filter({ hasText: `${key} registered.` })).toBeVisible()
}

// AC12, AC13: a project's path is pointed at another clone with the keyboard alone, and each
// refusal stays on the field in its own words.
test('a project’s repository path is changed by the keyboard alone, and a refusal says why', async ({
  page,
}) => {
  const key = `R${Math.random().toString(36).slice(2, 7).toUpperCase()}`
  const other = `O${Math.random().toString(36).slice(2, 7).toUpperCase()}`
  const first = repository()
  const taken = repository()
  await page.goto(appUrl('/'))
  await registerByKeyboard(page, key, first)
  await registerByKeyboard(page, other, taken)

  const item = page.getByRole('listitem').filter({ hasText: `${key} Moved ${key}` })
  await expect(item).toContainText(`Repository path: ${realpathSync.native(first)}`)
  const edit = item.getByRole('button', { name: `Edit repository path of ${key}` })
  const field = item.getByRole('textbox', { name: `Repository path of ${key}` })

  // A folder that is not a git repository.
  await tabTo(page, edit)
  await page.keyboard.press('Enter')
  await expect(field).toBeFocused()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(plainFolder())
  await page.keyboard.press('Enter')
  await expect(field).toBeFocused()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(/That folder is not a git repository\./)
  await expectAccessible(page)

  // A repository another project already has.
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(taken)
  await page.keyboard.press('Enter')
  await expect(field).toBeFocused()
  await expect(field).toHaveAccessibleDescription(
    new RegExp(`${other} already uses that repository\\.`),
  )
  await expectAccessible(page)

  // Another clone: saved, shown as the disk holds it, focus back on Edit, and announced.
  const second = repository()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(second)
  await page.keyboard.press('Enter')
  const stored = realpathSync.native(second)
  await expect(item).toContainText(`Repository path: ${stored}`)
  await expect(edit).toBeFocused()
  await expect(
    page.getByRole('status').filter({ hasText: `${key} now uses ${stored}.` }),
  ).toBeVisible()
  await expectAccessible(page)

  // Cancel closes the form and returns focus to Edit, changing nothing.
  await page.keyboard.press('Enter')
  await expect(field).toBeFocused()
  await tabTo(page, item.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  await expect(edit).toBeFocused()
  await expect(item).toContainText(`Repository path: ${stored}`)
})

// AC13: a change refused because a run of the project is in flight says so in the form's alert,
// which takes focus. The server's own 409 is proven by its suite (projects.test.ts AC9, AC18);
// here the answer is the server's exact one, so the journey does not race the fake runner.
test('a path change refused for a run in flight says so in the alert, which takes focus', async ({
  page,
}) => {
  const key = `F${Math.random().toString(36).slice(2, 7).toUpperCase()}`
  await page.goto(appUrl('/'))
  await registerByKeyboard(page, key, repository())
  await page.route(`**/api/projects/${key}`, (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'conflict',
            message: `${key}-2 has a run in flight`,
            details: { reason: 'run_in_flight', task: `${key}-2` },
          }),
        })
      : route.fallback(),
  )
  const item = page.getByRole('listitem').filter({ hasText: `${key} Moved ${key}` })
  await tabTo(page, item.getByRole('button', { name: `Edit repository path of ${key}` }))
  await page.keyboard.press('Enter')
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(repository())
  await page.keyboard.press('Enter')
  const alert = item.getByRole('alert').filter({
    hasText: `${key}-2 has a run in flight; let it finish, or cancel it, then change the path.`,
  })
  await expect(alert).toBeVisible()
  await expect(alert).toBeFocused()
  await expectAccessible(page)
})

// AC14 (AIDP-46): the setup-command form returns focus to its Edit button after Save and Cancel.
test('the setup-command form returns focus to its Edit button after Save and after Cancel', async ({
  page,
}) => {
  const key = `S${Math.random().toString(36).slice(2, 7).toUpperCase()}`
  await page.goto(appUrl('/'))
  await registerByKeyboard(page, key, repository())
  const item = page.getByRole('listitem').filter({ hasText: `${key} Moved ${key}` })
  const edit = item.getByRole('button', { name: `Edit setup command of ${key}` })

  await tabTo(page, edit)
  await page.keyboard.press('Enter')
  await expect(item.getByRole('textbox', { name: `Setup command of ${key}` })).toBeFocused()
  await page.keyboard.insertText('true')
  await page.keyboard.press('Enter')
  await expect(item).toContainText('Setup command: true')
  await expect(edit).toBeFocused()

  await page.keyboard.press('Enter')
  await tabTo(page, item.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  await expect(edit).toBeFocused()
  await expectAccessible(page)
})

// AC15: registration words a refused path by its reason.
test('registering a folder that is not a git repository says so on the path field', async ({
  page,
}) => {
  await page.goto(appUrl('/'))
  await chooseOwnClone(page)
  const fields: [string, string][] = [
    ['Key', `P${Math.random().toString(36).slice(2, 7).toUpperCase()}`],
    ['Name', 'Plain'],
    ['Repository path', plainFolder()],
    ['GitHub repository', 'owner/setup'],
    ['Base branch', 'main'],
  ]
  for (const [name, value] of fields)
    await page.getByRole('textbox', { name, exact: true }).fill(value)
  await page.getByRole('button', { name: 'Register' }).click()
  const path = page.getByRole('textbox', { name: 'Repository path', exact: true })
  await expect(path).toBeFocused()
  await expect(path).toHaveAccessibleDescription(/That folder is not a git repository\./)
  await expectAccessible(page)
})

const randomKey = (prefix: string) =>
  `${prefix}${Math.random().toString(36).slice(2, 7).toUpperCase()}`

// AC13: the board's own clone is the default, the choice is by the arrow keys, and a kept
// registration sends no path.
test('a repository the board keeps is registered by the keyboard, without a path', async ({
  page,
}) => {
  const key = randomKey('K')
  await page.goto(appUrl('/'))
  const kept = page.getByRole('radio', { name: 'A clone the board keeps' })
  const own = page.getByRole('radio', { name: 'A clone I keep on this machine' })
  const path = page.getByRole('textbox', { name: 'Repository path', exact: true })
  await expect(page.getByRole('radiogroup', { name: 'Where the repository lives' })).toBeVisible()
  await tabTo(page, kept)
  await expect(kept).toBeChecked()
  await expect(path).toHaveCount(0)
  await expectAccessible(page)

  await page.keyboard.press('ArrowDown')
  await expect(own).toBeChecked()
  await expect(own).toBeFocused()
  await expect(path).toBeVisible()
  await expectAccessible(page)

  await page.keyboard.press('ArrowUp')
  await expect(kept).toBeChecked()
  await expect(kept).toBeFocused()
  await expect(path).toHaveCount(0)

  const fields: [string, string][] = [
    ['Key', key],
    ['Name', `Kept ${key}`],
    ['GitHub repository', 'owner/kept'],
    ['Base branch', 'main'],
  ]
  for (const [name, value] of fields) {
    await tabTo(page, page.getByRole('textbox', { name, exact: true }))
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(value)
  }
  await tabTo(page, page.getByRole('button', { name: 'Register' }))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status').filter({ hasText: `${key} registered.` })).toBeVisible()
  const item = page.getByRole('listitem').filter({ hasText: `${key} Kept ${key}` })
  await expect(item).toContainText(
    `Repository path: ${join(runtime().keptHome, 'repos', key)} (kept by the board)`,
  )
  await expectAccessible(page)
})

// AC14: a project with its own path is switched to the board's clone, and a repository that
// cannot be cloned is refused in the form's alert, which takes focus.
test('a project switches to a clone the board keeps, and a refused clone says why', async ({
  page,
}) => {
  const key = randomKey('W')
  const broken = randomKey('B')
  await page.goto(appUrl('/'))
  await chooseOwnClone(page)
  const register = async (k: string, repo: string, github: string) => {
    const fields: [string, string][] = [
      ['Key', k],
      ['Name', `Switch ${k}`],
      ['Repository path', repo],
      ['GitHub repository', github],
      ['Base branch', 'main'],
    ]
    for (const [name, value] of fields)
      await page.getByRole('textbox', { name, exact: true }).fill(value)
    await page.getByRole('button', { name: 'Register' }).click()
    await expect(page.getByRole('status').filter({ hasText: `${k} registered.` })).toBeVisible()
  }
  await register(key, repository('kept'), 'owner/kept')
  await register(broken, repository('missing'), 'owner/missing')

  const item = page.getByRole('listitem').filter({ hasText: `${key} Switch ${key}` })
  await expect(item).not.toContainText('kept by the board')
  await item.getByRole('button', { name: `Edit repository path of ${key}` }).click()
  const group = item.getByRole('radiogroup', { name: `Where the repository of ${key} lives` })
  await expect(group.getByRole('radio', { name: 'A clone I keep on this machine' })).toBeChecked()
  await group.getByRole('radio', { name: 'A clone the board keeps' }).check()
  await expect(item.getByRole('textbox', { name: `Repository path of ${key}` })).toHaveCount(0)
  await expectAccessible(page)
  await item.getByRole('button', { name: 'Save' }).click()
  const stored = join(runtime().keptHome, 'repos', key)
  await expect(item).toContainText(`Repository path: ${stored} (kept by the board)`)
  await expect(
    page.getByRole('status').filter({ hasText: `${key} now uses ${stored}.` }),
  ).toBeVisible()
  await expectAccessible(page)

  const other = page.getByRole('listitem').filter({ hasText: `${broken} Switch ${broken}` })
  await other.getByRole('button', { name: `Edit repository path of ${broken}` }).click()
  await other.getByRole('radio', { name: 'A clone the board keeps' }).check()
  await other.getByRole('button', { name: 'Save' }).click()
  const alert = other.getByRole('alert').filter({
    hasText:
      'The board could not clone that repository. Check the name, and that this machine can read it.',
  })
  await expect(alert).toBeVisible()
  await expect(alert).toBeFocused()
  await expectAccessible(page)
})

// A command that resolves in the own path (an uncommitted script) but not in the board's clone
// of the base branch refuses the switch, and the alert names which command.
test.describe('a switch to the kept clone refused because a command does not resolve there', () => {
  const cases = [
    {
      title: 'test command',
      script: 'check.sh',
      sentence: 'The test command unit does not resolve in the board’s clone of the base branch.',
      setup: false,
    },
    {
      title: 'setup command',
      script: 'setup.sh',
      sentence: 'The setup command does not resolve in the board’s clone of the base branch.',
      setup: true,
    },
  ]
  for (const c of cases) {
    test(`a ${c.title} that only the own path has is named in the alert`, async ({
      page,
      request,
    }) => {
      const key = randomKey('K')
      const path = repository('kept')
      writeFileSync(join(path, c.script), '#!/bin/sh\ntrue\n')
      chmodSync(join(path, c.script), 0o755)
      const registered = await request.post(appUrl('/api/projects'), {
        data: {
          key,
          name: `Refuse ${key}`,
          repo_path: path,
          github_repo: 'owner/kept',
          base_branch: 'main',
          ...(c.setup ? { setup_command: `./${c.script}` } : {}),
        },
      })
      expect(registered.ok()).toBe(true)
      if (!c.setup) {
        const added = await request.post(appUrl(`/api/projects/${key}/test-commands`), {
          data: { name: 'unit', command: `./${c.script}` },
        })
        expect(added.ok()).toBe(true)
      }

      await page.goto(appUrl('/'))
      const item = page.getByRole('listitem').filter({ hasText: `${key} Refuse ${key}` })
      await item.getByRole('button', { name: `Edit repository path of ${key}` }).click()
      await item.getByRole('radio', { name: 'A clone the board keeps' }).check()
      await item.getByRole('button', { name: 'Save' }).click()
      const alert = item.getByRole('alert').filter({ hasText: c.sentence })
      await expect(alert).toBeVisible()
      await expect(alert).toBeFocused()
      await expectAccessible(page)
      await item.getByRole('button', { name: 'Cancel' }).click()
      await expect(item).toContainText(`Repository path: ${realpathSync.native(path)}`)
    })
  }
})

test('registering a repository the board cannot clone says so on the GitHub field', async ({
  page,
}) => {
  await page.goto(appUrl('/'))
  const fields: [string, string][] = [
    ['Key', randomKey('C')],
    ['Name', 'Missing'],
    ['GitHub repository', 'owner/missing'],
    ['Base branch', 'main'],
  ]
  for (const [name, value] of fields)
    await page.getByRole('textbox', { name, exact: true }).fill(value)
  await page.getByRole('button', { name: 'Register' }).click()
  const github = page.getByRole('textbox', { name: 'GitHub repository', exact: true })
  await expect(github).toBeFocused()
  await expect(github).toHaveAccessibleDescription(/The board could not clone that repository\./)
  await expectAccessible(page)
})
