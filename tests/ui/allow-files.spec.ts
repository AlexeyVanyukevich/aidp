import { expect, test } from './fixtures'
import type { APIRequestContext, Page, Route } from '@playwright/test'
import { appUrl, approvedTask, expectAccessible, runtime, tabTo } from './helpers'

// Allow files on a card blocked at the tests stage. The stuck project's card is blocked at push;
// its task is read through a stub that moves the block to `tests`, because the fake runner has
// no script that fails the test command with a file outside the plan.
const RUN = { timeout: 90_000 }
const stuck = () => ({ key: 'STK', name: 'Stuck', path: runtime().stuckPath, repo: 'owner/stuck' })
const FIRST = 'tests/ui/global-setup.ts'
const SECOND = 'tests/ui/pr-review.spec.ts'
const ALLOWED = 'Allowed 2 files for this run. Commit the fix in the worktree, then Resume.'

const BLOCK = {
  cause: 'step_failed',
  stage: 'tests',
  command: 'files gate',
  output: 'the build changed files the run does not allow, on attempt 3',
}

async function openBlocked(
  page: Page,
  request: APIRequestContext,
  title: string,
  stage: 'tests' | 'push',
) {
  const key = await approvedTask(request, stuck(), title)
  const tasks = (await (await request.get(appUrl('/api/projects/STK/tasks'))).json()) as {
    tasks: { id: string; key: string }[]
  }
  const id = tasks.tasks.find((task) => task.key === key)!.id
  if (stage === 'tests')
    await page.route(`**/api/tasks/${id}`, async (route: Route) => {
      if (route.request().method() !== 'GET') return route.continue()
      const response = await route.fetch()
      const body = (await response.json()) as { block: unknown }
      return route.fulfill({
        response,
        json: { ...body, block: body.block === null ? null : BLOCK },
      })
    })
  await page.goto(appUrl('/p/STK'))
  await page
    .getByRole('region', { name: 'Blocked' })
    .getByRole('link', { name: new RegExp(`^${key} `) })
    .click(RUN)
  return { id, card: page.getByRole('dialog', { name: title }) }
}

const refusal = (path: string, reason: string) => ({
  status: 400,
  contentType: 'application/json',
  body: JSON.stringify({
    error: 'validation_error',
    message: 'no',
    details: { field: 'files', path, reason },
  }),
})

/** Answers allow-files with a success and records the bodies it was sent. */
async function stubAllow(page: Page, id: string, sent: unknown[], answer?: object) {
  await page.route(`**/api/tasks/${id}/actions/allow-files`, async (route: Route) => {
    sent.push(route.request().postDataJSON())
    if (answer !== undefined) return route.fulfill(answer)
    const response = await route.fetch({ url: appUrl(`/api/tasks/${id}`), method: 'GET' })
    return route.fulfill({ response })
  })
}

test('Allow files sends the paths, announces it and leaves focus on Resume', async ({
  page,
  request,
}) => {
  const { id, card } = await openBlocked(page, request, 'Allow files at tests', 'tests')
  const sent: unknown[] = []
  await stubAllow(page, id, sent)
  const field = card.getByRole('textbox', { name: 'Files to allow' })
  const button = card.getByRole('button', { name: 'Allow files' })
  const resume = card.getByRole('button', { name: 'Resume' })
  await expect(field).toBeVisible(RUN)

  // The form follows Command output and comes before the actions row.
  await expect(card.getByText('Command output')).toBeVisible()
  const order = await card.evaluate((root) => {
    const at = (text: string, selector: string) =>
      [...root.querySelectorAll(selector)].find((e) => e.textContent?.trim() === text)
    const nodes = [
      at('Command output', 'summary'),
      root.querySelector('textarea'),
      at('Allow files', 'button'),
      at('Resume', 'button'),
    ]
    return nodes.every((node, index) =>
      index === 0 || !node || !nodes[index - 1]
        ? true
        : !!(nodes[index - 1]!.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
    )
  })
  expect(order).toBe(true)
  await expect(field).toHaveAccessibleDescription(
    'One path per line, relative to the worktree. End a directory with /.',
  )
  await expectAccessible(page)

  await field.fill(`  ${FIRST}\n\n${SECOND}  \n`)
  await button.click()
  await expect.poll(() => sent).toEqual([{ files: [FIRST, SECOND] }])
  await expect(field).toHaveValue('')
  await expect(card.getByRole('status').filter({ hasText: ALLOWED })).toBeVisible()
  await expect(resume).toBeFocused()
  await expectAccessible(page)
})

test('a refusal naming files puts the error on the field and focuses it', async ({
  page,
  request,
}) => {
  const { id, card } = await openBlocked(page, request, 'Refused allowance', 'tests')
  const sent: unknown[] = []
  await stubAllow(page, id, sent, refusal('.env', 'env_file'))
  const field = card.getByRole('textbox', { name: 'Files to allow' })
  await expect(field).toBeVisible(RUN)
  await field.fill('.env')
  await card.getByRole('button', { name: 'Allow files' }).click()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toBeFocused()
  await expect(field).toHaveAccessibleDescription(/\.env: .*secrets file/)
  await expect(card.getByText(/^\.env: /)).toBeVisible()
  await expect(field).toHaveValue('.env')
  await expectAccessible(page)
})

test('an empty field sends nothing, says so and focuses the field', async ({ page, request }) => {
  const { id, card } = await openBlocked(page, request, 'Empty allowance', 'tests')
  const sent: unknown[] = []
  await stubAllow(page, id, sent)
  const field = card.getByRole('textbox', { name: 'Files to allow' })
  await expect(field).toBeVisible(RUN)
  await field.fill('  \n ')
  await card.getByRole('button', { name: 'Allow files' }).click()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(/Name at least one file/)
  await expect(field).toBeFocused()
  expect(sent).toEqual([])
  await expectAccessible(page)
})

test('a card blocked at push has no Files to allow field', async ({ page, request }) => {
  const { card } = await openBlocked(page, request, 'No allowance at push', 'push')
  await expect(card.getByRole('button', { name: 'Resume' })).toBeVisible(RUN)
  await expect(card.getByRole('textbox', { name: 'Files to allow' })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Allow files' })).toHaveCount(0)
})

test('the keyboard reaches the field, Allow files and Resume, and Resume keeps focus', async ({
  page,
  request,
}) => {
  const { id, card } = await openBlocked(page, request, 'Keyboard allowance', 'tests')
  const sent: unknown[] = []
  await stubAllow(page, id, sent)
  const field = card.getByRole('textbox', { name: 'Files to allow' })
  const button = card.getByRole('button', { name: 'Allow files' })
  const resume = card.getByRole('button', { name: 'Resume' })
  await expect(field).toBeVisible(RUN)
  await tabTo(page, field)
  await page.keyboard.type(`${FIRST}\n${SECOND}`)
  await page.keyboard.press('Tab')
  await expect(button).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(card.getByRole('status').filter({ hasText: ALLOWED })).toBeVisible()
  await expect(resume).toBeFocused()
  expect(sent).toEqual([{ files: [FIRST, SECOND] }])
})

test('Use these files fills the field, sends nothing and moves focus to it', async ({
  page,
  request,
}) => {
  const { id, card } = await openBlocked(page, request, 'Suggested files', 'tests')
  const sent: unknown[] = []
  await stubAllow(page, id, sent)
  const help = {
    id: 'recommend-1',
    approval_id: null,
    decision: 'stopped_run',
    subject: null,
    question_index: null,
    mode: 'recommend',
    status: 'succeeded',
    result: {
      mode: 'recommend',
      why_stopped: 'Two journeys outside the plan fail.',
      action: 'allow_files',
      files: [FIRST, SECOND],
      reasoning: 'The change broke their setup.',
      unsure: 'Whether more journeys fail.',
    },
    reason: null,
    created_at: '2026-12-05T10:00:00Z',
  }
  await page.route(`**/api/tasks/${id}/helps`, (route: Route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([help]) }),
  )
  await page.reload()
  const field = card.getByRole('textbox', { name: 'Files to allow' })
  await expect(field).toBeVisible(RUN)
  await field.fill('notes.txt')
  await expect(card.getByText('Suggested action:')).toBeVisible(RUN)
  await expect(card.getByText('Allow files', { exact: true }).first()).toBeVisible()
  await card.getByRole('button', { name: 'Use these files' }).click()
  await expect(field).toHaveValue(`notes.txt\n${FIRST}\n${SECOND}`)
  await expect(field).toBeFocused()
  expect(
    await field.evaluate((e: HTMLTextAreaElement) => [
      e.selectionStart,
      e.selectionEnd,
      e.value.length,
    ]),
  ).toEqual([
    `notes.txt\n${FIRST}\n${SECOND}`.length,
    `notes.txt\n${FIRST}\n${SECOND}`.length,
    `notes.txt\n${FIRST}\n${SECOND}`.length,
  ])
  await expect(
    card.getByRole('status').filter({ hasText: 'The suggested files are in Files to allow.' }),
  ).toBeVisible()
  expect(sent).toEqual([])
  await expect(card.getByRole('button', { name: 'Resume' })).toBeEnabled()
  await expect(card.getByRole('button', { name: 'Cancel run' })).toBeEnabled()
  await expectAccessible(page)
})
