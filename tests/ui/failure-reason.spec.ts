import { expect, test } from './fixtures'
import type { APIRequestContext, Page } from '@playwright/test'
import { appUrl, expectAccessible, registerProject, runtime, SPEC } from './helpers'

// A Failed task says why on its card, announces it once, and names the cause on its tile.
const draft = () => ({ key: 'DFT', name: 'Drafts', path: runtime().draftPath, repo: 'owner/draft' })
const REASON = 'the build made no commit on attempt 3'

async function newTask(request: APIRequestContext, title: string) {
  await registerProject(request, draft())
  const task = (await (
    await request.post(appUrl('/api/projects/DFT/tasks'), { data: { title } })
  ).json()) as { id: string; key: string }
  await request.post(appUrl(`/api/tasks/${task.id}/specs`), { data: { body_md: SPEC } })
  return task
}

/** Serves the task, and the board's tile of it, as in the state the test sets. */
async function mockState(page: Page, id: string, current: () => 'running' | 'failed') {
  const failure = { cause: 'no_commit', reason: REASON, stage: 'tests', phase: 'build', attempt: 3 }
  await page.route(`**/api/tasks/${id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const json = (await response.json()) as object
    const failed = current() === 'failed'
    await route.fulfill({
      response,
      json: { ...json, state: current(), failure: failed ? failure : null },
    })
  })
  await page.route('**/api/projects/DFT/tasks', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const json = (await response.json()) as { tasks: { id: string }[] }
    const tasks = json.tasks.map((t) =>
      t.id === id
        ? {
            ...t,
            state: current(),
            failure_cause: current() === 'failed' ? 'no_commit' : null,
          }
        : t,
    )
    await route.fulfill({ response, json: { ...json, tasks } })
  })
}

test('a task that turns Failed while its card is open is announced once, with its reason', async ({
  page,
  request,
}) => {
  const task = await newTask(request, 'Fail while open')
  let state: 'running' | 'failed' = 'running'
  await mockState(page, task.id, () => state)
  await page.goto(appUrl(`/p/DFT/${task.id}`))
  const card = page.getByRole('dialog', { name: 'Fail while open' })
  await expect(card.getByText(`${task.key} · Running`)).toBeVisible()

  state = 'failed'
  await request.post(appUrl(`/api/tasks/${task.id}/specs`), { data: { body_md: `${SPEC}\n` } })
  const said = card.getByRole('status').filter({ hasText: `${task.key} failed: ${REASON}` })
  await expect(said).toHaveCount(1)
  await expect(card.getByText(`The last run did not finish: ${REASON}.`)).toBeVisible()
  await expectAccessible(page)
})

test('a card opened on an already Failed task announces nothing, and its tile names the cause', async ({
  page,
  request,
}) => {
  const task = await newTask(request, 'Already failed')
  await mockState(page, task.id, () => 'failed')
  await page.goto(appUrl('/p/DFT'))
  const tile = page.getByRole('link', { name: new RegExp(`^${task.key} `) })
  await expect(tile.getByText('No commit')).toBeVisible()
  await expect(tile).not.toContainText(REASON)
  await tile.click()
  const card = page.getByRole('dialog', { name: 'Already failed' })
  await expect(card.getByText(`The last run did not finish: ${REASON}.`)).toBeVisible()
  await expect(card.getByRole('status').filter({ hasText: `${task.key} failed:` })).toHaveCount(0)
  await expectAccessible(page)
})
