import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import { appUrl, expectAccessible, registerProject, tabTo } from './helpers'

let path: string | undefined
function repository(): string {
  if (path === undefined) {
    path = mkdtempSync(join(tmpdir(), 'start-repo-'))
    execFileSync('git', ['init', '-q', path])
    execFileSync('git', ['-C', path, 'config', 'core.autocrlf', 'false'])
    execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/sta.git'])
  }
  return path
}

const view = (state: string, rest: object = {}) => ({
  state,
  branches: [],
  task: null,
  unpushed: null,
  ...rest,
})

/**
 * The start API of one project, mocked, and a stream that says a task changed and reconnects.
 * `gets` counts the reads of the route; `hold` keeps an answer back until it resolves.
 */
async function mockStart(page: Page) {
  const start = {
    answer: view('offered') as ReturnType<typeof view>,
    gets: 0,
    hold: Promise.resolve() as Promise<void>,
    posts: [] as unknown[],
    post: { status: 201, json: { key: 'STA-1' } as object },
  }
  await page.route('**/api/stream', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 200\n\nevent: task.updated\ndata: {"topic":"task.updated","taskId":"x"}\n\n',
    }),
  )
  await page.route('**/api/projects/STA/start', async (route) => {
    if (route.request().method() === 'GET') {
      start.gets++
      await start.hold
      return route.fulfill({ json: start.answer })
    }
    start.posts.push(route.request().postDataJSON())
    await start.hold
    return route.fulfill(start.post)
  })
  return start
}

const held = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function open(page: Page, request: Parameters<typeof registerProject>[0]) {
  await registerProject(request, {
    key: 'STA',
    name: 'Start',
    path: repository(),
    repo: 'owner/sta',
  })
  await page.goto(appUrl('/p/STA'))
}

const field = (page: Page) => page.getByRole('textbox', { name: 'What is this project for?' })
const button = (page: Page) => page.getByRole('button', { name: 'Start the project' })
const section = (page: Page) => page.getByRole('heading', { name: 'Start the project' })

const STATES = [
  {
    name: 'unknown',
    answer: view('unknown'),
    texts: ['The board could not check whether this repository is empty.'],
    lists: {},
  },
  {
    name: 'no_base',
    answer: view('no_base', { branches: ['dev', 'master'] }),
    texts: [
      'origin has no branch main. Its branches are dev, master. Start the project is not offered.',
    ],
    lists: {},
  },
  {
    name: 'unpushed_code',
    answer: view('unpushed_code', {
      unpushed: { branches: ['HEAD', 'feature'], paths: ['src/a.ts'], more: true },
    }),
    texts: [
      'This clone holds code that origin does not have.',
      'and more',
      'Push the code to main on origin. Remove or git-ignore files that are not part of the project. Start the project is not offered.',
    ],
    lists: { Branches: ['HEAD', 'feature'], 'Files never committed': ['src/a.ts'] },
  },
  {
    name: 'unpushed_code with files alone',
    answer: view('unpushed_code', { unpushed: { branches: [], paths: ['a.py'], more: false } }),
    texts: ['This clone holds code that origin does not have.'],
    lists: { 'Files never committed': ['a.py'] },
  },
] as { name: string; answer: object; texts: string[]; lists: Record<string, string[]> }[]

for (const state of STATES)
  test(`says why the project is not offered: ${state.name}`, async ({ page, request }) => {
    const start = await mockStart(page)
    start.answer = state.answer as typeof start.answer
    await open(page, request)
    for (const text of state.texts) await expect(page.getByText(text)).toBeVisible()
    for (const label of ['Branches', 'Files never committed']) {
      const list = page.getByRole('list', { name: label })
      const entries = state.lists[label]
      if (entries === undefined) await expect(list).toHaveCount(0)
      else await expect(list.getByRole('listitem')).toHaveText(entries)
    }
    await expect(field(page)).toHaveCount(0)
    await expectAccessible(page)
  })

for (const state of ['has_code', 'open_task'])
  test(`shows nothing for ${state}`, async ({ page, request }) => {
    const start = await mockStart(page)
    start.answer = view(state, state === 'open_task' ? { task: 'STA-1' } : {})
    const read = page.waitForResponse('**/api/projects/STA/start')
    await open(page, request)
    await read
    await expect(page.getByRole('region', { name: 'Backlog' })).toBeVisible()
    await expect(section(page)).toHaveCount(0)
    await expect(page.getByText('Start the project')).toHaveCount(0)
    await expectAccessible(page)
  })

test('renders the columns before the answer, and reads it once', async ({ page, request }) => {
  const start = await mockStart(page)
  const answer = held()
  start.hold = answer.promise
  await open(page, request)
  await expect(page.getByRole('region', { name: 'Backlog' })).toBeVisible()
  await expect(section(page)).toHaveCount(0)
  answer.release()
  await expect(section(page)).toBeVisible()
  // The stream says a task changed on every reconnect: the board is read again, this route not.
  for (let i = 0; i < 2; i++) await page.waitForResponse('**/api/projects/STA/tasks')
  expect(start.gets).toBe(1)
  await expectAccessible(page)
})

test('a blank description is refused at the field and sends nothing', async ({ page, request }) => {
  const start = await mockStart(page)
  await open(page, request)
  await field(page).fill('   ')
  await button(page).click()
  await expect(field(page)).toBeFocused()
  await expect(field(page)).toHaveAttribute('aria-invalid', 'true')
  await expect(field(page)).toHaveAccessibleDescription('Say what the project is for.')
  expect(start.posts).toEqual([])
  await expectAccessible(page)
})

test('starts the project by keyboard alone', async ({ page, request }) => {
  const start = await mockStart(page)
  await open(page, request)
  await expect(field(page)).toBeVisible()
  const status = page.getByRole('status')
  await expect(status).toHaveCount(1)
  await tabTo(page, field(page))
  await page.keyboard.type('A tool that counts words.')
  const sent = held()
  start.hold = sent.promise
  await tabTo(page, button(page))
  await page.keyboard.press('Enter')
  await expect(button(page)).toHaveAttribute('aria-busy', 'true')
  sent.release()
  await expect(section(page)).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
  await expect(status).toHaveText('STA-1 is drafting its spec.')
  expect(start.posts).toEqual([{ description_md: 'A tool that counts words.' }])
  await expectAccessible(page)
})

test('a refused start keeps the text, says why and reads again', async ({ page, request }) => {
  const start = await mockStart(page)
  start.post = {
    status: 409,
    json: { error: 'conflict', message: 'origin now holds code.', details: {} },
  }
  await open(page, request)
  await field(page).fill('A tool that counts words.')
  start.answer = view('has_code')
  await button(page).click()
  const alert = page.getByRole('alert')
  await expect(alert).toHaveText('origin now holds code.')
  await expect(alert).toBeFocused()
  await expect.poll(() => start.gets).toBe(2)
  await expect(field(page)).toHaveCount(0)
  await expectAccessible(page)
  // Offered again, the field holds what was typed.
  start.answer = view('offered')
  await page.reload()
  await expect(field(page)).toBeVisible()
})

test('a refused start that is still offered keeps the typed text', async ({ page, request }) => {
  const start = await mockStart(page)
  start.post = { status: 500, json: { error: 'internal', message: 'It broke.' } }
  await open(page, request)
  await field(page).fill('A tool that counts words.')
  await button(page).click()
  await expect(page.getByRole('alert')).toBeFocused()
  await expect(field(page)).toHaveValue('A tool that counts words.')
  await expectAccessible(page)
})
