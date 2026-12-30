import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures'
import { appUrl, expectAccessible, tabTo } from './helpers'

const PROBLEM = 'Enter a lesson of up to 500 characters.'

/** A project of its own with these lessons, and its row on the Projects page, its section closed. */
async function projectWith(page: Page, request: APIRequestContext, texts: string[] = []) {
  const key = `L${Math.random().toString(36).slice(2, 7).toUpperCase()}`
  const path = mkdtempSync(join(tmpdir(), 'lessons-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/lessons.git'])
  const registered = await request.post(appUrl('/api/projects'), {
    data: {
      key,
      name: 'Lessons',
      repo_path: path,
      github_repo: 'owner/lessons',
      base_branch: 'main',
    },
  })
  expect(registered.ok()).toBe(true)
  for (const text of texts) await addByRequest(request, key, text)
  await page.goto(appUrl('/'))
  return { key, ...section(page, key) }
}

async function addByRequest(request: APIRequestContext, key: string, text: string) {
  const added = await request.post(appUrl(`/api/projects/${key}/lessons`), { data: { text } })
  expect(added.status()).toBe(201)
}

function section(page: Page, key: string) {
  const item = page.getByRole('listitem').filter({ hasText: `${key} Lessons` })
  const button = (name: string) => item.getByRole('button', { name, exact: true })
  return {
    item,
    heading: (count: number) => item.getByText(`Spec lessons of ${key} (${count})`),
    field: item.getByRole('textbox', { name: `New spec lesson for ${key}` }),
    add: button('Add lesson'),
    edit: (n: number) => button(`Edit lesson ${n} of ${key}`),
    remove: (n: number) => button(`Remove lesson ${n} of ${key}`),
    editField: (n: number) => item.getByRole('textbox', { name: `Lesson ${n} of ${key}` }),
    save: button('Save'),
    cancel: button('Cancel'),
    said: (sentence: string) => page.getByRole('status').filter({ hasText: sentence }),
  }
}

async function press(page: Page, target: Locator): Promise<void> {
  await tabTo(page, target)
  await page.keyboard.press('Enter')
}

test('a lesson is added, edited, kept over a reload and removed', async ({ page, request }) => {
  const s = await projectWith(page, request)
  await expect(s.field).toBeHidden()
  await expectAccessible(page)
  await s.heading(0).click()
  await expect(s.item).toContainText('No spec lessons')
  await expectAccessible(page)

  await s.field.fill('Name the file a requirement changes.')
  await s.add.click()
  await expect(s.said(`Lesson added to ${s.key}.`)).toBeVisible()
  await expect(s.heading(1)).toBeVisible()
  await expect(s.item).toContainText('Name the file a requirement changes.')
  await expect(s.field).toHaveValue('')
  await expect(s.field).toBeFocused()
  await expectAccessible(page)

  // A second add says the same sentence: the region is emptied first, so it is announced again.
  const region = await s.said(`Lesson added to ${s.key}.`).elementHandle()
  await region!.evaluate((element) => {
    const seen: string[] = []
    Object.assign(element, { seen })
    new MutationObserver(() => seen.push(element.textContent ?? '')).observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    })
  })
  await s.field.fill('A second lesson.')
  await s.add.click()
  await expect(s.heading(2)).toBeVisible()
  await expect
    .poll(() => region!.evaluate((element) => (element as unknown as { seen: string[] }).seen))
    .toEqual(['', `Lesson added to ${s.key}.`])

  await s.edit(1).click()
  await expectAccessible(page)
  await s.editField(1).fill('Cite the line.')
  await s.save.click()
  await expect(s.said(`Lesson saved for ${s.key}.`)).toBeVisible()
  await expect(s.item).toContainText('Cite the line.')
  await expectAccessible(page)

  await page.reload()
  await s.heading(2).click()
  await expect(s.item).toContainText('Cite the line.')
  await expect(s.item).toContainText('A second lesson.')
  await expect(s.item).not.toContainText('Name the file')

  await s.remove(2).click()
  await expect(s.said(`Lesson removed from ${s.key}.`)).toBeVisible()
  await expect(s.heading(1)).toBeVisible()
  await s.remove(1).click()
  await expect(s.heading(0)).toBeVisible()
  await expect(s.item).toContainText('No spec lessons')
  await expectAccessible(page)
  await page.reload()
  await s.heading(0).click()
  await expect(s.item).toContainText('No spec lessons')
})

test('focus stays on the lessons through every change made by the keyboard', async ({
  page,
  request,
}) => {
  const s = await projectWith(page, request, ['First.', 'Second.'])
  await press(page, s.heading(2))

  await tabTo(page, s.field)
  await page.keyboard.insertText('Third.')
  await press(page, s.add)
  await expect(s.heading(3)).toBeVisible()
  await expect(s.field).toBeFocused()
  await expect(s.field).toHaveValue('')

  await press(page, s.edit(2))
  await expect(s.editField(2)).toBeFocused()
  await press(page, s.save)
  await expect(s.edit(2)).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(s.editField(2)).toBeFocused()
  await press(page, s.cancel)
  await expect(s.edit(2)).toBeFocused()

  await press(page, s.remove(2))
  await expect(s.heading(2)).toBeVisible()
  await expect(s.edit(2)).toBeFocused()
  await press(page, s.remove(2))
  await expect(s.heading(1)).toBeVisible()
  await expect(s.edit(1)).toBeFocused()
  await press(page, s.remove(1))
  await expect(s.heading(0)).toBeVisible()
  await expect(s.field).toBeFocused()
})

test('a removal whose neighbour is being edited focuses that edit field', async ({
  page,
  request,
}) => {
  const s = await projectWith(page, request, ['First.', 'Second.'])
  await press(page, s.heading(2))
  await press(page, s.edit(2))
  await expect(s.editField(2)).toBeFocused()
  await press(page, s.remove(1))
  await expect(s.heading(1)).toBeVisible()
  await expect(s.editField(1)).toBeFocused()
  await expect(s.editField(1)).toHaveValue('Second.')
})

test('a blank or over-long lesson is refused on its field', async ({ page, request }) => {
  const s = await projectWith(page, request, ['First.'])
  await s.heading(1).click()

  for (const text of ['   ', 'x'.repeat(501)]) {
    await s.field.fill(text)
    await s.add.click()
    await expect(s.field).toBeFocused()
    await expect(s.field).toHaveAttribute('aria-invalid', 'true')
    await expect(s.field).toHaveAccessibleDescription(new RegExp(PROBLEM))
    await expectAccessible(page)
  }

  await s.edit(1).click()
  for (const text of ['   ', 'x'.repeat(501)]) {
    await s.editField(1).fill(text)
    await s.save.click()
    await expect(s.editField(1)).toBeFocused()
    await expect(s.editField(1)).toHaveAttribute('aria-invalid', 'true')
    await expect(s.editField(1)).toHaveAccessibleDescription(PROBLEM)
    await expectAccessible(page)
  }
  await s.cancel.click()
  await expect(s.heading(1)).toBeVisible()
  await expect(s.item).toContainText('First.')
})

const lessons = (count: number) =>
  Array.from({ length: count }, (_, i) => `Lesson number ${i + 1}.`)

test('the thirtieth lesson closes the add field until one is removed', async ({
  page,
  request,
}) => {
  // Without the live stream the page keeps what it last read, as one that missed an update does.
  await page.route('**/api/stream', (route) => route.abort())
  const s = await projectWith(page, request, lessons(29))
  await s.heading(29).click()
  await s.field.fill('The thirtieth.')
  await s.add.click()
  await expect(s.heading(30)).toBeVisible()
  await expect(s.edit(30)).toBeFocused()
  await expect(s.field).toHaveCount(0)
  await expect(s.add).toHaveCount(0)
  await expect(s.item).toContainText(
    `${s.key} holds 30 lessons, the most it can. Remove one to add another.`,
  )
  await expectAccessible(page)

  await s.remove(30).click()
  await expect(s.heading(29)).toBeVisible()
  await expect(s.field).toBeVisible()

  // The thirtieth is made elsewhere, while the page still shows 29.
  await addByRequest(request, s.key, 'Added elsewhere.')
  await s.field.fill('One too many.')
  await s.add.click()
  await expect(s.field).toBeFocused()
  await expect(s.field).toHaveAttribute('aria-invalid', 'true')
  await expect(s.field).toHaveAccessibleDescription(
    new RegExp(`${s.key} already holds 30 lessons\\.`),
  )
  await expect(s.field).toHaveValue('One too many.')
  await expectAccessible(page)
})

test('a failed request says which in an alert that takes focus', async ({ page, request }) => {
  const s = await projectWith(page, request, ['First.'])
  await page.route(`**/api/projects/${s.key}/lessons**`, (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'internal', message: 'failed' }),
    }),
  )
  await s.heading(1).click()
  const alert = (verb: string) =>
    s.item.getByRole('alert').filter({ hasText: `The lesson could not be ${verb}. Try again.` })

  await s.field.fill('Typed and kept.')
  await s.add.click()
  await expect(alert('added')).toBeFocused()
  await expect(s.field).toHaveValue('Typed and kept.')
  await expectAccessible(page)

  await s.edit(1).click()
  await s.editField(1).fill('Changed and kept.')
  await s.save.click()
  await expect(alert('saved')).toBeFocused()
  await expect(s.editField(1)).toHaveValue('Changed and kept.')
  await expectAccessible(page)
  await s.cancel.click()

  await s.remove(1).click()
  await expect(alert('removed')).toBeFocused()
  await expect(s.heading(1)).toBeVisible()
  await expect(s.field).toHaveValue('Typed and kept.')
  await expectAccessible(page)
})

test('a long lesson wraps inside a narrow window', async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const long = 'x'.repeat(500)
  const s = await projectWith(page, request, [long])
  await s.heading(1).click()
  // The text's own extent: a paragraph's box stays in the window while unwrapped text runs out.
  const textEnd = await s.item.getByText(long).evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    return range.getBoundingClientRect().right
  })
  expect(textEnd).toBeLessThanOrEqual(360)
  await expectAccessible(page)
})
