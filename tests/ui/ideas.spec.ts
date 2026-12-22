import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import { appUrl, expectAccessible, registerProject, runtime, tabTo } from './helpers'

const project = () => ({ key: 'ASK', name: 'Asks', path: runtime().askPath, repo: 'owner/ask' })

const TOO_LONG = 'Keep the focus note to 1,000 characters.'
const description = '**Where:** a\n**Found:** b\n**Idea:** c\n**Benefit:** d'

const idea = (number: number, run: number, title: string, overrides: object = {}) => ({
  id: crypto.randomUUID(),
  run: { kind: 'ideas', number: run },
  phase: 'ideas',
  number,
  project: 'ASK',
  title,
  description_md: description,
  kind: 'improvement',
  platforms: [],
  related: false,
  bearing_md: 'Seen while reading the retries.',
  workaround_md: null,
  offered: ['file', 'dismiss'],
  outcome: null as string | null,
  filed_task: null as { id: string; key: string; title: string } | null,
  created_at: '2026-12-21T10:00:00Z',
  settled_at: null,
  ...overrides,
})

const ideasRun = (number: number, note: string | null = null) => ({
  id: crypto.randomUUID(),
  number,
  status: 'running',
  note,
  reason: null as string | null,
  created_at: `2026-12-21T1${number}:00:00Z`,
  ended_at: null,
})

/**
 * The ideas API of one page, mocked, with a board that changes when the journey says so. The
 * stream is mocked too: it ends after one notice and the page reconnects, so every change shows.
 */
async function mockBoard(page: Page) {
  const board = {
    requests: [] as ReturnType<typeof ideasRun>[],
    ideas: [] as ReturnType<typeof idea>[],
    helps: [] as object[],
    /** What the next request answers; a 409 names the run already in flight. */
    refuse: false,
    sent: [] as unknown[],
  }
  await page.route('**/api/stream', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 200\n\nevent: ideas.updated\ndata: {"topic":"ideas.updated","key":"ASK"}\n\n',
    }),
  )
  await page.route('**/api/projects/ASK/ideas', (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { requests: board.requests, ideas: board.ideas, helps: board.helps },
      })
    board.sent.push(route.request().postDataJSON())
    const note = (route.request().postDataJSON() as { note?: string }).note ?? null
    const run = ideasRun(board.requests.length + 1, board.refuse ? null : note)
    board.requests = [run, ...board.requests]
    if (!board.refuse) return route.fulfill({ status: 201, json: run })
    board.refuse = false
    return route.fulfill({
      status: 409,
      json: { error: 'conflict', message: 'x', details: { reason: 'in_flight', run } },
    })
  })
  await page.route('**/api/projects/ASK/ideas/*/settle', (route) => {
    const id = route.request().url().split('/').at(-2)
    const { variant } = route.request().postDataJSON() as { variant: string }
    board.ideas = board.ideas.map((item) =>
      item.id !== id
        ? item
        : {
            ...item,
            offered: [],
            outcome: variant,
            filed_task:
              variant === 'file'
                ? { id: crypto.randomUUID(), key: 'ASK-10', title: item.title }
                : null,
          },
    )
    return route.fulfill({ json: board.ideas.find((item) => item.id === id) })
  })
  await page.route('**/api/projects/ASK/ideas/*/helps', (route) => {
    const id = route.request().url().split('/').at(-2)
    const help = {
      id: crypto.randomUUID(),
      approval_id: null,
      decision: 'proposal',
      subject: { proposal_id: id },
      question_index: null,
      mode: 'check',
      status: 'queued',
      result: null,
      reason: null,
      created_at: '2026-12-21T13:00:00Z',
    }
    board.helps = [help]
    return route.fulfill({ status: 201, json: help })
  })
  return {
    board,
    end(number: number, ideas: ReturnType<typeof idea>[], reason: string | null = null) {
      board.ideas = [...board.ideas, ...ideas]
      board.requests = board.requests.map((run) =>
        run.number !== number
          ? run
          : { ...run, status: reason === null ? 'succeeded' : 'failed', reason },
      )
    },
    suggest() {
      board.helps = board.helps.map((help) => ({
        ...help,
        status: 'succeeded',
        result: {
          mode: 'advise',
          variant: 'file',
          reasoning: 'The delays are unbounded.',
          unsure: 'How often it matters.',
        },
      }))
    },
  }
}

const parts = (page: Page) => ({
  heading: page.getByRole('heading', { level: 1, name: 'Ideas for ASK · Asks' }),
  field: page.getByRole('textbox', { name: 'Focus (optional)' }),
  send: page.getByRole('button', { name: 'Suggest ideas', exact: true }),
  status: (text: string) => page.getByRole('status').filter({ hasText: text }),
  problem: (text: string) => page.getByRole('alert').filter({ hasText: text }),
  card: (title: string) => page.getByRole('article', { name: title }),
})

test('the Ideas page requests, reads, settles and reports as the spec says', async ({
  page,
  request,
}) => {
  await registerProject(request, project())
  const mock = await mockBoard(page)
  const ui = parts(page)

  await page.goto(appUrl('/p/ASK'))
  await page.getByRole('link', { name: 'Suggest ideas' }).click()
  await expect(ui.heading).toBeFocused()
  await expect(page.getByRole('main')).toBeVisible()
  await expect(page.getByText('No ideas yet')).toBeVisible()
  await expectAccessible(page)

  await ui.field.fill('x'.repeat(1001))
  await ui.send.click()
  await expect(page.getByText(TOO_LONG)).toBeVisible()
  await expect(ui.field).toHaveAttribute('aria-invalid', 'true')
  await expect(ui.field).toHaveAccessibleDescription(TOO_LONG)
  await expect(ui.field).toBeFocused()
  expect(mock.board.sent).toEqual([])
  await expectAccessible(page)

  // Another request is already in flight: the page shows it, with no second error.
  mock.board.refuse = true
  await ui.field.fill('retries')
  await ui.send.click()
  await expect(ui.status('Looking for ideas (Ideas run 1)…')).toBeVisible()
  await expect(ui.send).toBeDisabled()
  await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0)
  mock.end(1, [])
  await expect(ui.status('Ideas run 1 proposed 0 ideas.')).toBeVisible()
  await expect(ui.send).toBeEnabled()

  await ui.field.fill('look at retries')
  await ui.send.click()
  await expect(ui.status('Looking for ideas (Ideas run 2)…')).toBeVisible()
  await expect(ui.send).toBeDisabled()
  expect(mock.board.sent.at(-1)).toEqual({ note: 'look at retries' })
  await expect(page.getByRole('heading', { level: 2, name: 'Ideas run 2' })).toBeVisible()
  await expect(page.getByText('look at retries', { exact: false })).toBeVisible()
  await expectAccessible(page)

  mock.end(2, [idea(1, 2, 'Cap the retry delay'), idea(2, 2, 'Cache the plan')])
  await expect(ui.status('Ideas run 2 proposed 2 ideas.')).toBeVisible()
  await expect(ui.status('New idea: Cap the retry delay.')).toBeVisible()
  const first = ui.card('Cap the retry delay')
  const second = ui.card('Cache the plan')
  const title = first.getByRole('heading', { level: 3, name: 'Cap the retry delay' })
  await expect(title).toHaveAttribute('tabindex', '-1')
  await expect(first.getByText('improvement', { exact: true })).toBeVisible()
  await expect(first.getByText('open', { exact: true })).toBeVisible()
  await expect(first.getByText('To ASK')).toBeVisible()
  await expect(first.getByText('Why it came up here:')).toBeVisible()
  await expect(first.getByText('Description', { exact: true })).toBeVisible()
  for (const name of ['File in ASK', 'Dismiss', 'Suggest how to settle'])
    await expect(first.getByRole('button', { name, exact: true })).toHaveAccessibleDescription(
      'Cap the retry delay',
    )
  await expectAccessible(page)

  await first.getByRole('button', { name: 'Suggest how to settle' }).click()
  await expect(first.getByRole('button', { name: 'Suggest how to settle' })).toHaveAttribute(
    'aria-busy',
    'true',
  )
  mock.suggest()
  await expect(first.getByRole('heading', { name: 'Suggested settlement' })).toBeVisible()
  await expect(first.getByText('Suggested:')).toBeVisible()
  await expect(first.getByText('The delays are unbounded.')).toBeVisible()
  await expect(first.getByText('How often it matters.')).toBeVisible()
  await expectAccessible(page)

  await first.getByRole('button', { name: 'File in ASK', exact: true }).click()
  await expect(title).toBeFocused()
  await expect(ui.status('Filed ASK-10: Cap the retry delay.')).toBeVisible()
  await expect(first.getByRole('link', { name: 'ASK-10' })).toBeVisible()
  await expect(first.getByText('filed', { exact: true })).toBeVisible()
  await expect(first.getByRole('button')).toHaveCount(0)

  await second.getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(second.getByRole('heading', { level: 3 })).toBeFocused()
  await expect(ui.status('Dismissed: Cache the plan.')).toBeVisible()
  await expect(second.getByText('dismissed', { exact: true })).toBeVisible()
  await expectAccessible(page)

  await ui.send.click()
  await expect(ui.status('Looking for ideas (Ideas run 3)…')).toBeVisible()
  mock.end(3, [], 'the runner stopped')
  const problem = ui.problem('Ideas run 3 failed: the runner stopped.')
  await expect(problem).toBeVisible()
  await expect(problem).toBeFocused()
  await expectAccessible(page)
})

test('the Ideas page works by keyboard alone, with focus where it belongs', async ({
  page,
  request,
}) => {
  await registerProject(request, project())
  const mock = await mockBoard(page)
  const ui = parts(page)

  await page.goto(appUrl('/p/ASK'))
  const link = page.getByRole('link', { name: 'Suggest ideas' })
  await tabTo(page, link)
  await page.keyboard.press('Enter')
  await expect(ui.heading).toBeFocused()

  await tabTo(page, ui.field)
  await page.keyboard.insertText('x'.repeat(1001))
  await tabTo(page, ui.send)
  await page.keyboard.press('Enter')
  await expect(page.getByText(TOO_LONG)).toBeVisible()
  await expect(ui.field).toBeFocused()

  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('retries')
  await tabTo(page, ui.send)
  await page.keyboard.press('Enter')
  await expect(ui.status('Looking for ideas (Ideas run 1)…')).toBeVisible()
  // The button is disabled while the request runs, so the field beside it holds focus.
  await expect(ui.send).toBeDisabled()
  await expect(ui.field).toBeFocused()

  mock.end(1, [idea(1, 1, 'Cap the retry delay'), idea(2, 1, 'Cache the plan')])
  await expect(ui.status('Ideas run 1 proposed 2 ideas.')).toBeVisible()
  await expect(ui.field).toBeFocused()

  const first = ui.card('Cap the retry delay')
  const ask = first.getByRole('button', { name: 'Suggest how to settle' })
  await tabTo(page, ask)
  await page.keyboard.press('Enter')
  await expect(ask).toHaveAttribute('aria-busy', 'true')
  await expect(ask).toBeFocused()
  mock.suggest()
  await expect(first.getByRole('heading', { name: 'Suggested settlement' })).toBeVisible()
  await expect(ask).toBeFocused()

  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(first.getByRole('button', { name: 'File in ASK', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(first.getByRole('heading', { level: 3 })).toBeFocused()

  const second = ui.card('Cache the plan')
  await tabTo(page, second.getByRole('button', { name: 'Dismiss', exact: true }))
  await page.keyboard.press('Enter')
  await expect(second.getByRole('heading', { level: 3 })).toBeFocused()
  await expectAccessible(page)
})
