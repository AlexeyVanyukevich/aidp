import { execFileSync } from 'node:child_process'
import type { APIRequestContext, Page } from '@playwright/test'
import pg from 'pg'
import { GOOD_TOKEN, type AddedPull } from './fake-github'
import { expect, test } from './fixtures'
import { appUrl, expectAccessible, registerProject, runtime, tabTo } from './helpers'

/** A project of its own: it keeps a saved token, which no other journey may read through. */
const project = () => ({
  key: 'ATT',
  name: 'Attach',
  path: runtime().attachPath,
  repo: 'owner/attach',
})

/**
 * A card in Review whose delivery run pushed its branch and opened no pull request. It is seeded:
 * the journeys' runner has a gh, so a run it made would open one.
 */
async function branchOnlyCard(request: APIRequestContext, title: string) {
  await registerProject(request, project())
  expect(
    (
      await request.put(appUrl('/api/projects/ATT/github-token'), { data: { token: GOOD_TOKEN } })
    ).status(),
  ).toBe(204)
  const task = (await (
    await request.post(appUrl('/api/projects/ATT/tasks'), { data: { title } })
  ).json()) as { id: string; key: string }
  const branch = `board/${task.key}`
  execFileSync('git', ['-C', runtime().attachPath, 'push', '-q', 'origin', `HEAD:${branch}`])
  const db = new pg.Client({ connectionString: runtime().databaseUrl })
  await db.connect()
  try {
    await db.query(
      `insert into runs (task_id, kind, number, spec_version, status, branch, queued_at, ended_at)
       values ($1, 'delivery', 1, 1, 'succeeded', $2, now(), now())`,
      [task.id, branch],
    )
    await db.query(`update tasks set state = 'review' where id = $1`, [task.id])
  } finally {
    await db.end()
  }
  return { key: task.key, branch }
}

async function pullRequest(request: APIRequestContext, pull: Omit<AddedPull, 'repo'>) {
  const added = await request.post(`${runtime().githubURL}/_test/pulls`, {
    data: { repo: 'owner/attach', ...pull },
  })
  expect(added.ok()).toBe(true)
}

async function openPrTab(page: Page, key: string, title: string) {
  await page.goto(appUrl('/p/ATT'))
  await page
    .getByRole('region', { name: 'Review' })
    .getByRole('link', { name: new RegExp(`^${key} `) })
    .click()
  const card = page.getByRole('dialog', { name: title })
  await card.getByRole('tab', { name: 'PR', exact: true }).click()
  return card.getByRole('tabpanel', { name: 'PR', exact: true })
}

test('Find pull request attaches the open one of the branch, by keyboard', async ({
  page,
  request,
}) => {
  const title = 'Find the pull request'
  const { key, branch } = await branchOnlyCard(request, title)
  await pullRequest(request, { number: 41, branch, state: 'open' })
  const pr = await openPrTab(page, key, title)
  const find = pr.getByRole('button', { name: 'Find pull request' })
  await expect(pr.getByRole('textbox', { name: 'Pull request number or URL' })).toBeVisible()
  await expectAccessible(page)

  await tabTo(page, find)
  await page.keyboard.press('Enter')
  await expect(
    page.getByRole('status').filter({ hasText: `Attached pull request #41 to ${key}.` }),
  ).toBeVisible()
  await expect(pr.getByRole('link', { name: /^Pull request #41/ })).toHaveAttribute(
    'href',
    'https://github.com/owner/attach/pull/41',
  )
  await expect(pr.getByRole('heading', { level: 3, name: 'Files changed' })).toBeVisible()
  await expect(pr.getByRole('listitem').filter({ hasText: 'src/retry.ts' })).toBeVisible()
  await expect(pr.getByRole('region', { name: 'Send back with changes' })).toBeVisible()
  await expect(find).toHaveCount(0)
  await expectAccessible(page)
})

test('a closed pull request is refused in words, and the controls stay', async ({
  page,
  request,
}) => {
  const title = 'Attach a closed pull request'
  const { key, branch } = await branchOnlyCard(request, title)
  await pullRequest(request, { number: 42, branch, state: 'closed' })
  const pr = await openPrTab(page, key, title)
  const field = pr.getByRole('textbox', { name: 'Pull request number or URL' })

  await tabTo(page, field)
  await page.keyboard.type('42')
  await page.keyboard.press('Enter')
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription('That pull request is not open.')
  await expect(field).toBeFocused()
  await expect(
    page.getByRole('status').filter({ hasText: 'That pull request is not open.' }),
  ).toHaveCount(1)
  await expect(pr.getByRole('button', { name: 'Find pull request' })).toBeVisible()
  await expect(pr.getByRole('button', { name: 'Attach pull request' })).toBeVisible()
  await expectAccessible(page)
})
