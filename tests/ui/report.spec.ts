import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { appUrl, expectAccessible, registerProject, tabTo } from './helpers'

// A fixed zone and clock: the day boundaries.
test.use({ timezoneId: 'Europe/Berlin', locale: 'en-US' })

const NOON = new Date('2026-05-30T12:00:00Z')
/** The local start of 1 May and of 31 May. */
const MAY_1 = '2026-04-30T22:00:00.000Z'
const MAY_31 = '2026-05-30T22:00:00.000Z'

async function project(request: APIRequestContext): Promise<string> {
  const path = mkdtempSync(join(tmpdir(), 'report-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'config', 'core.autocrlf', 'false'])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/report.git'])
  const key = `R${Math.random().toString(36).slice(2, 8).toUpperCase()}`
  await registerProject(request, { key, name: 'Report', path, repo: 'owner/report' })
  return key
}

/** The query of each report the page asks for. */
function reportRequests(page: Page, key: string): Record<string, string>[] {
  const seen: Record<string, string>[] = []
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.pathname === `/api/projects/${key}/report`)
      seen.push(Object.fromEntries(url.searchParams))
  })
  return seen
}

/** Focuses a date field afresh, so what is typed starts at its first part. */
async function enter(page: Page, field: Locator): Promise<void> {
  await page.getByRole('button', { name: 'Apply' }).focus()
  await field.focus()
}

/**
 * The order of a date field's parts, as indexes into year, month, day. Chromium on macOS takes it
 * from the system's region, whatever locale the test sets, so it is read from a field on a page of
 * its own: ArrowUp in each part shows which one it is.
 */
async function partOrder(page: Page): Promise<number[]> {
  const scratch = await page.context().newPage()
  await scratch.setContent('<input type="date" value="2026-05-10">')
  const field = scratch.locator('input')
  await field.focus()
  const order: number[] = []
  let before = (await field.inputValue()).split('-')
  for (let part = 0; part < 3; part++) {
    await scratch.keyboard.press('ArrowUp')
    const after = (await field.inputValue()).split('-')
    order.push(after.findIndex((value, index) => value !== before[index]))
    before = after
    await scratch.keyboard.press('ArrowRight')
  }
  await scratch.close()
  expect([...order].sort()).toEqual([0, 1, 2])
  return order
}

/** Types a `YYYY-MM-DD` day into a date field, its parts in the field's own order. */
async function typeDay(page: Page, field: Locator, day: string, order: number[]): Promise<void> {
  const parts = day.split('-')
  await enter(page, field)
  for (const [position, index] of order.entries()) {
    await page.keyboard.type(parts[index]!)
    // A full month or day moves on by itself; a year takes more digits, so it does not.
    if (index === 0 && position < 2) await page.keyboard.press('ArrowRight')
  }
}

/** Empties a date field, one part at a time. */
async function clear(page: Page, field: Locator): Promise<void> {
  await enter(page, field)
  for (let part = 0; part < 3; part++) {
    await page.keyboard.press('Backspace')
    await page.keyboard.press('ArrowRight')
  }
}

test('the report is reached and its range changed by keyboard alone', async ({ page, request }) => {
  const key = await project(request)
  const order = await partOrder(page)
  const seen = reportRequests(page, key)
  await page.clock.setFixedTime(NOON)
  await page.goto(appUrl(`/p/${key}`))
  const link = page.getByRole('link', { name: 'Report', exact: true })
  await expect(link).toBeVisible()
  await tabTo(page, link)
  await page.keyboard.press('Enter')

  await expect(page).toHaveURL(appUrl(`/p/${key}/report`))
  await expect(page.getByRole('heading', { level: 1, name: `${key} report` })).toBeFocused()
  const from = page.getByLabel('From', { exact: true })
  const to = page.getByLabel('To', { exact: true })
  const status = page.getByRole('main').locator('.announce')
  await expect(from).toHaveValue('2026-05-01')
  await expect(to).toHaveValue('2026-05-30')
  await expect(page.getByRole('rowheader', { name: 'Pull request merge rate' })).toBeVisible()
  await expect(status).toHaveText('')
  expect(seen).toEqual([{ from: MAY_1, to: MAY_31 }])
  await expectAccessible(page)

  // Typing asks for nothing; Enter applies, once.
  await typeDay(page, from, '2026-05-10', order)
  await expect(from).toHaveValue('2026-05-10')
  expect(seen).toHaveLength(1)
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('Report shows 2026-05-10 to 2026-05-30.')
  expect(seen.slice(1)).toEqual([{ from: '2026-05-09T22:00:00.000Z', to: MAY_31 }])

  // A cleared field sends nothing for it.
  await clear(page, to)
  await expect(to).toHaveValue('')
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('Report shows everything from 2026-05-10.')
  expect(seen.slice(2)).toEqual([{ from: '2026-05-09T22:00:00.000Z' }])
  await expectAccessible(page)

  // From after To: the field says so, takes focus, and nothing is asked.
  await typeDay(page, to, '2026-05-01', order)
  await page.keyboard.press('Enter')
  await expect(from).toBeFocused()
  await expect(from).toHaveAttribute('aria-invalid', 'true')
  await expect(from).toHaveAccessibleDescription('From must be on or before To.')
  expect(seen).toHaveLength(3)
  await expectAccessible(page)

  // Half a date is not a cleared one.
  await enter(page, to)
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')
  await expect(to).toBeFocused()
  await expect(to).toHaveAccessibleDescription('Enter a whole date, or clear the field.')
  await expect(from).not.toHaveAttribute('aria-invalid', 'true')
  expect(seen).toHaveLength(3)

  await typeDay(page, to, '2026-05-20', order)
  await tabTo(page, page.getByRole('button', { name: 'Apply' }))
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('Report shows 2026-05-10 to 2026-05-20.')
  await expect(to).not.toHaveAttribute('aria-invalid', 'true')
  expect(seen.slice(3)).toEqual([
    { from: '2026-05-09T22:00:00.000Z', to: '2026-05-20T22:00:00.000Z' },
  ])
})
