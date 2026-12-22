import { expect, test } from './fixtures'
import type { APIRequestContext, Page, Route } from '@playwright/test'
import { appUrl, approvedTask, expectAccessible, registerProject, runtime } from './helpers'

// Review pull request on the PR tab. A card in Review with a pull request comes from the fake
// runner; the helper's answers are stubbed, because the fake helper has no script for a review.
const RUN = { timeout: 90_000 }
const ask = () => ({ key: 'ASK', name: 'Asks', path: runtime().askPath, repo: 'owner/ask' })
const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01'

const refusal = (status: number) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify({ error: status === 409 ? 'conflict' : 'internal_error', message: 'no' }),
})
const REFUSALS = [
  [409, 'This card changed meanwhile; its latest state is shown.'],
  [500, 'That did not work. Try again.'],
] as const

interface StubbedHelp {
  id: string
  approval_id: null
  decision: 'pull_request'
  subject: { pr_run_id: string }
  question_index: null
  mode: 'code_review'
  status: 'running' | 'succeeded' | 'failed'
  result: unknown
  reason: string | null
  created_at: string
}

const review = (change: Partial<StubbedHelp>): StubbedHelp => ({
  id: 'review-1',
  approval_id: null,
  decision: 'pull_request',
  subject: { pr_run_id: 'run' },
  question_index: null,
  mode: 'code_review',
  status: 'running',
  result: null,
  reason: null,
  created_at: '2026-11-13T10:00:00Z',
  ...change,
})

const RESULT = {
  mode: 'code_review',
  verdict: 'changes',
  blockers: 1,
  findings: [
    {
      kind: 'bug',
      where: 'src/retry.ts:3',
      text: 'The delay is not capped',
      matters: 'A retry may wait for hours',
      destination: 'blocker',
      evidence: 'src/retry.ts:3',
    },
  ],
  unsure: 'Every file not skipped was read whole.',
  commit: COMMIT,
  skipped: [{ path: 'package-lock.json', skip: 'lockfile' }],
  next_step: 'fix_by_hand',
  reasoning: 'One line caps the delay.',
}

async function inReview(request: APIRequestContext, title: string) {
  await registerProject(request, ask())
  const key = await approvedTask(request, ask(), title)
  const tasks = (await (await request.get(appUrl('/api/projects/ASK/tasks'))).json()) as {
    tasks: { id: string; key: string }[]
  }
  const id = tasks.tasks.find((task) => task.key === key)!.id
  await expect
    .poll(
      async () =>
        ((await (await request.get(appUrl(`/api/tasks/${id}`))).json()) as { state: string }).state,
      RUN,
    )
    .toBe('review')
  return { key, id }
}

async function openPrTab(page: Page, key: string, title: string) {
  await page.goto(appUrl('/p/ASK'))
  await page
    .getByRole('region', { name: 'Review' })
    .getByRole('link', { name: new RegExp(`^${key} `) })
    .click(RUN)
  const card = page.getByRole('dialog', { name: title })
  await card.getByRole('tab', { name: 'PR', exact: true }).click()
  return { card, pr: card.getByRole('tabpanel', { name: 'PR', exact: true }) }
}

/** Serves the helps list from `state.list`, and answers a POST by running `onPost`. */
async function stubHelps(
  page: Page,
  id: string,
  state: { list: StubbedHelp[] },
  onPost: () => void,
) {
  await page.route(`**/api/tasks/${id}/helps`, async (route: Route) => {
    if (route.request().method() === 'POST') {
      onPost()
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(state.list[0]),
      })
    } else
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(state.list),
      })
  })
}

/** The board's queries are fresh for 10 s; once stale, a return to the tab reads them again. */
const refetch = async (page: Page) => {
  await page.waitForTimeout(10_500)
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
}

test('Review pull request is busy while it runs, then shows the review and announces it', async ({
  page,
  request,
}) => {
  const title = 'Review a pull request'
  const task = await inReview(request, title)
  const state = { list: [] as StubbedHelp[] }
  await stubHelps(page, task.id, state, () => {
    state.list = [review({})]
  })
  const { card, pr } = await openPrTab(page, task.key, title)
  const button = pr.getByRole('button', { name: 'Review pull request' })
  await expect(button).toBeVisible(RUN)

  // Focus order: the pull request link, Review pull request, then what follows.
  await pr.getByRole('link', { name: /^Pull request #/ }).focus()
  await page.keyboard.press('Tab')
  await expect(button).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(button).toHaveAttribute('aria-busy', 'true')
  await expect(button).toBeFocused()

  await card.getByRole('tab', { name: 'Timeline' }).click()
  state.list = [review({ status: 'succeeded', result: RESULT })]
  await refetch(page)
  await expect(
    card.getByRole('status').filter({ hasText: 'Pull request review ready for abcdef0.' }),
  ).toBeVisible()
  await card.getByRole('tab', { name: 'PR', exact: true }).click()

  const heading = pr.getByRole('heading', { level: 3, name: 'Pull request review of abcdef0' })
  await expect(heading).toBeVisible()
  const files = pr.getByRole('heading', { level: 3, name: 'Files changed' })
  const before = await heading.evaluate(
    (h, f) => !!(h.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING),
    await files.elementHandle(),
  )
  expect(before).toBe(true)
  await expect(pr).toContainText('The delay is not capped')
  await expect(pr).toContainText('Why it matters: A retry may wait for hours')
  await expect(pr.locator('.zl-badge', { hasText: 'bug' })).toBeVisible()
  await expectAccessible(page)
})

test('a refused review request shows the problem notice with focus', async ({ page, request }) => {
  const title = 'Refused review'
  const task = await inReview(request, title)
  const { card, pr } = await openPrTab(page, task.key, title)
  for (const [status, words] of REFUSALS) {
    await page.route(`**/api/tasks/${task.id}/helps`, (route) => {
      if (route.request().method() === 'POST') return route.fulfill(refusal(status))
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await pr.getByRole('button', { name: 'Review pull request' }).click(RUN)
    const notice = card.getByRole('alert').filter({ hasText: words })
    await expect(notice).toBeVisible()
    await expect(notice).toBeFocused()
    await page.unroute(`**/api/tasks/${task.id}/helps`)
  }
})

test('a review that fails is shown and announced with its reason on any tab', async ({
  page,
  request,
}) => {
  const title = 'Failed review'
  const task = await inReview(request, title)
  const state = { list: [] as StubbedHelp[] }
  await stubHelps(page, task.id, state, () => {
    state.list = [review({})]
  })
  const { card, pr } = await openPrTab(page, task.key, title)
  await pr.getByRole('button', { name: 'Review pull request' }).click(RUN)
  await card.getByRole('tab', { name: 'Timeline' }).click()
  state.list = [review({ status: 'failed', reason: 'the branch `x` is not on origin' })]
  await refetch(page)
  await expect(
    card
      .getByRole('status')
      .filter({ hasText: 'No pull request review: the branch `x` is not on origin.' }),
  ).toBeVisible()
  await card.getByRole('tab', { name: 'PR', exact: true }).click()
  await expect(pr).toContainText('No pull request review: the branch `x` is not on origin')
})

test('a card in Done has no Review pull request button', async ({ page, request }) => {
  const title = 'Done without a review'
  const task = await inReview(request, title)
  expect(
    (await request.patch(appUrl(`/api/tasks/${task.id}`), { data: { state: 'done' } })).ok(),
  ).toBe(true)
  await page.goto(appUrl('/p/ASK'))
  await page
    .getByRole('region', { name: 'Done' })
    .getByRole('link', { name: new RegExp(`^${task.key} `) })
    .click(RUN)
  const card = page.getByRole('dialog', { name: title })
  await card.getByRole('tab', { name: 'PR', exact: true }).click()
  await expect(card.getByRole('button', { name: 'Review pull request' })).toHaveCount(0)
})

// The step and File presses on a pull request review (AC14, AC17): pressed in the browser, with
// the request caught. The helps listing is stubbed, as above.
const OUTSIDE = {
  kind: 'risk',
  where: 'src/dead.ts:1',
  text: '**Where:** src/dead.ts\n**Found:** today\n**Problem:** a copy\n**Impact:** drift',
  matters: 'Two copies drift',
  destination: 'outside',
  evidence: 'src/dead.ts:1',
  title: 'Dead letters repeat the retry loop',
  project: 'DFT',
  on_board: null,
}
const WITH_OUTSIDE = (next_step: string) => ({
  ...RESULT,
  next_step,
  findings: [...RESULT.findings, OUTSIDE],
})

test('Close the pull request, then Re-run sends the note built from the blockers, not the outside finding', async ({
  page,
  request,
}) => {
  const title = 'Close and re-run press'
  const task = await inReview(request, title)
  const state = {
    list: [review({ status: 'succeeded', result: WITH_OUTSIDE('rerun_again') })],
  }
  await stubHelps(page, task.id, state, () => undefined)
  let body: { note?: string } | undefined
  await page.route(`**/api/tasks/${task.id}/helps/review-1/close-and-rerun`, (route) => {
    body = route.request().postDataJSON() as { note?: string }
    return route.fulfill({ status: 200, json: { state: 'ready' } })
  })
  const { pr } = await openPrTab(page, task.key, title)
  const button = pr.getByRole('button', {
    name: 'Close the pull request, then Re-run and plan again',
  })
  await expect(button).toBeVisible(RUN)
  await expect(button).toHaveAccessibleDescription(
    '1 outside finding not filed; it leaves the card with this review.',
  )
  await expectAccessible(page)
  await button.click()
  await expect.poll(() => body).toBeDefined()
  expect(body!.note).toContain(
    '- blocker, bug (src/retry.ts:3): The delay is not capped Evidence: src/retry.ts:3',
  )
  expect(body!.note).not.toContain('Dead letters')
  expect(body!.note).not.toContain('src/dead.ts')
  await expectAccessible(page)
})

test('File names its project, then focus is on the On the board line and the status says what was filed', async ({
  page,
  request,
}) => {
  const title = 'File an outside finding'
  const task = await inReview(request, title)
  const state = {
    list: [review({ status: 'succeeded', result: WITH_OUTSIDE('fix_by_hand') })],
  }
  await stubHelps(page, task.id, state, () => undefined)
  await page.route(`**/api/tasks/${task.id}/helps/review-1/findings/1/file`, (route) => {
    state.list = [
      review({
        status: 'succeeded',
        result: {
          ...WITH_OUTSIDE('fix_by_hand'),
          findings: [
            RESULT.findings[0],
            { ...OUTSIDE, on_board: { key: 'DFT-9', state: 'backlog' } },
          ],
        },
      }),
    ]
    return route.fulfill({
      status: 201,
      json: { key: 'DFT-9', state: 'backlog', title: OUTSIDE.title },
    })
  })
  const { card, pr } = await openPrTab(page, task.key, title)
  const file = pr.getByRole('button', {
    name: 'File as a task: Dead letters repeat the retry loop in DFT',
  })
  await expect(file).toBeVisible(RUN)
  await expectAccessible(page)
  await file.click()
  const filed = pr.getByText('On the board as DFT-9 (backlog)')
  await expect(filed).toBeFocused()
  await expect(
    card.getByRole('status').filter({ hasText: `Filed DFT-9: ${OUTSIDE.title}.` }),
  ).toBeVisible()
  await expect(file).toHaveCount(0)
  await expectAccessible(page)
})

test('a refused File shows the problem notice with focus, naming the duplicate', async ({
  page,
  request,
}) => {
  const title = 'File refused'
  const task = await inReview(request, title)
  const state = {
    list: [review({ status: 'succeeded', result: WITH_OUTSIDE('fix_by_hand') })],
  }
  await stubHelps(page, task.id, state, () => undefined)
  await page.route(`**/api/tasks/${task.id}/helps/review-1/findings/1/file`, (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: 'conflict',
        message: 'no',
        details: { reason: 'duplicate', key: 'DFT-4', state: 'backlog' },
      },
    }),
  )
  const { card, pr } = await openPrTab(page, task.key, title)
  await pr
    .getByRole('button', { name: 'File as a task: Dead letters repeat the retry loop in DFT' })
    .click(RUN)
  const notice = card
    .getByRole('alert')
    .filter({ hasText: 'DFT-4 (backlog) already has this title.' })
  await expect(notice).toBeVisible()
  await expect(notice).toBeFocused()
  await expectAccessible(page)
})

// Send back with changes (AIDP-59): the three presses, with the request caught.
test('Send back: a blank field sends nothing and is invalid; words send the trimmed note', async ({
  page,
  request,
}) => {
  const title = 'Send back by hand'
  const task = await inReview(request, title)
  let body: { note?: string; help_id?: string } | undefined
  let calls = 0
  await page.route(`**/api/tasks/${task.id}/actions/send-back`, (route) => {
    calls += 1
    body = route.request().postDataJSON() as { note?: string; help_id?: string }
    return route.fulfill({ status: 200, json: { state: 'ready' } })
  })
  const { card, pr } = await openPrTab(page, task.key, title)
  const heading = pr.getByRole('heading', { level: 3, name: 'Send back with changes' })
  await expect(heading).toBeVisible(RUN)
  const files = pr.getByRole('heading', { level: 3, name: 'Files changed' })
  expect(
    await heading.evaluate(
      (h, f) => !!(h.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING),
      await files.elementHandle(),
    ),
  ).toBe(true)
  const field = pr.getByRole('textbox', { name: 'Changes to make' })
  await expect(field).toHaveAccessibleDescription(/Verify runs again before the card returns/)
  await expectAccessible(page)

  await pr.getByRole('button', { name: 'Send back', exact: true }).click()
  expect(calls).toBe(0)
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(/Say what to change\./)
  await expect(field).toBeFocused()
  await expectAccessible(page)

  await field.fill('  cap the delay  ')
  await pr.getByRole('button', { name: 'Send back', exact: true }).click()
  await expect.poll(() => body).toBeDefined()
  expect(calls).toBe(1)
  expect(body).toEqual({ note: 'cap the delay' })
  await expect(
    card.getByRole('status').filter({ hasText: `${task.key} sent back with changes.` }),
  ).toBeVisible()
})

test('Send back refuses a note over 4,000 characters before sending, with its length', async ({
  page,
  request,
}) => {
  const title = 'Send back too long'
  const task = await inReview(request, title)
  let calls = 0
  await page.route(`**/api/tasks/${task.id}/actions/send-back`, (route) => {
    calls += 1
    return route.fulfill({ status: 200, json: { state: 'ready' } })
  })
  const { pr } = await openPrTab(page, task.key, title)
  const field = pr.getByRole('textbox', { name: 'Changes to make' })
  await expect(field).toBeVisible(RUN)
  await field.fill('x'.repeat(4_001))
  await pr.getByRole('button', { name: 'Send back', exact: true }).click()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(
    /The note is 4,001 characters; at most 4,000 can be sent\./,
  )
  await expect(field).toBeFocused()
  expect(calls).toBe(0)
  await expectAccessible(page)
})

test('Send back to fix on the branch sends the help id and the note built from the blockers', async ({
  page,
  request,
}) => {
  const title = 'Send back step'
  const task = await inReview(request, title)
  const state = {
    list: [review({ status: 'succeeded', result: WITH_OUTSIDE('fix_by_hand') })],
  }
  await stubHelps(page, task.id, state, () => undefined)
  let body: { note?: string; help_id?: string } | undefined
  await page.route(`**/api/tasks/${task.id}/actions/send-back`, (route) => {
    body = route.request().postDataJSON() as { note?: string; help_id?: string }
    return route.fulfill({ status: 200, json: { state: 'ready' } })
  })
  const { card, pr } = await openPrTab(page, task.key, title)
  await expect(pr).not.toContainText('AIDP-59')
  const button = pr.getByRole('button', { name: 'Send back to fix on the branch' })
  await expect(button).toBeVisible(RUN)
  await expect(button).toHaveAccessibleDescription(
    '1 outside finding not filed; it leaves the card with this review.',
  )
  await expectAccessible(page)
  await button.click()
  await expect.poll(() => body).toBeDefined()
  expect(body!.help_id).toBe('review-1')
  expect(body!.note).toContain(
    '- blocker, bug (src/retry.ts:3): The delay is not capped Evidence: src/retry.ts:3',
  )
  expect(body!.note).not.toContain('Dead letters')
  await expect(
    card.getByRole('status').filter({ hasText: `${task.key} sent back with changes.` }),
  ).toBeVisible()
})

test('Use the pull request review fills the send-back field, and Send back sends it; a refusal shows the notice', async ({
  page,
  request,
}) => {
  const title = 'Send back with the review'
  const task = await inReview(request, title)
  const state = {
    list: [review({ status: 'succeeded', result: WITH_OUTSIDE('fix_by_hand') })],
  }
  await stubHelps(page, task.id, state, () => undefined)
  let refuse = true
  let body: { note?: string; help_id?: string } | undefined
  await page.route(`**/api/tasks/${task.id}/actions/send-back`, (route) => {
    if (refuse) return route.fulfill(refusal(409))
    body = route.request().postDataJSON() as { note?: string; help_id?: string }
    return route.fulfill({ status: 200, json: { state: 'ready' } })
  })
  const { card, pr } = await openPrTab(page, task.key, title)
  await pr.getByRole('button', { name: 'Use the pull request review' }).click(RUN)
  await pr.getByRole('button', { name: 'Fill note' }).click()
  const field = pr.getByRole('textbox', { name: 'Changes to make' })
  await expect(field).toHaveValue(/The delay is not capped/)
  await expect(field).not.toHaveValue(/Dead letters/)
  await expect(field).toBeFocused()

  await pr.getByRole('button', { name: 'Send back', exact: true }).click()
  const notice = card
    .getByRole('alert')
    .filter({ hasText: 'This card changed meanwhile; its latest state is shown.' })
  await expect(notice).toBeVisible()
  await expect(notice).toBeFocused()

  refuse = false
  await pr.getByRole('button', { name: 'Send back', exact: true }).click()
  await expect.poll(() => body).toBeDefined()
  expect(body!.help_id).toBeUndefined()
  expect(body!.note).toContain('The delay is not capped')
})
