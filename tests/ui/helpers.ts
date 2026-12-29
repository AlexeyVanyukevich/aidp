import AxeBuilder from '@axe-core/playwright'
import {
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type Locator,
  type Page,
} from '@playwright/test'
import { published, type HostedRuntime, type Runtime } from './stack-support.js'

export function runtime(): Runtime {
  const stack = published.stack
  if (stack === undefined) throw new Error('No stack was started: import `test` from ./fixtures')
  return {
    ...stack,
    get hosted(): HostedRuntime {
      const hosted = published.hosted
      if (hosted === undefined)
        throw new Error('The hosted fixture was not requested: list `hostedServer` in the test')
      return hosted
    },
  }
}

export const appUrl = (path: string) => `${runtime().baseURL}${path}`

/** Chooses the registration form's "A clone I keep on this machine", which shows the path field. */
export async function chooseOwnClone(page: Page): Promise<void> {
  await page.getByRole('radio', { name: 'A clone I keep on this machine' }).check()
}

/** WCAG 2.2 AA, as the kit's journey rule names it: one list for every scan. */
export const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

/** Scans the page as it stands; any violation fails the journey. */
export async function expectAccessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
  expect(violations).toEqual([])
}

/**
 * Presses Tab until `target` has focus, as a keyboard user would; fails after `limit` presses. The
 * default allows for the Projects page's list, which every journey's project lengthens by a link
 * and an Edit button for its repository path, its setup command and each of its links.
 */
export async function tabTo(page: Page, target: Locator, limit = 200): Promise<void> {
  for (let press = 0; press < limit; press++) {
    if (await target.evaluate((element) => element === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused()
}

/** True when focus is inside the open dialog. */
export const focusInDialog = (page: Page) =>
  page.evaluate(() => document.activeElement?.closest('dialog[open]') != null)

/** The text of whatever has focus — for an element with no role, as the card's state line. */
export const focusedText = (page: Page) =>
  page.evaluate(() => document.activeElement?.textContent?.trim())

export const SPEC = `## Goal
Failed deliveries back off.

## Requirements
1. R1 – Retries back off

## Acceptance criteria
- AC1 (R1): Given a failure Then it retries after 1, 2 and 4 seconds

## Open questions
`

export interface ProjectSetup {
  key: string
  name: string
  path: string
  repo: string
}

/** A target repository registered once, through the API; later calls find it there. */
export async function registerProject(
  request: APIRequestContext,
  project: ProjectSetup,
): Promise<void> {
  const projects = (await (await request.get(appUrl('/api/projects'))).json()) as { key: string }[]
  if (!projects.some((p) => p.key === project.key)) {
    const registered = await request.post(appUrl('/api/projects'), {
      data: {
        key: project.key,
        name: project.name,
        repo_path: project.path,
        github_repo: project.repo,
        base_branch: 'main',
      },
    })
    expect(registered.ok()).toBe(true)
    // A new project has chosen no sign-in, and its runs would block: these use the machine's.
    const chose = await request.patch(appUrl(`/api/projects/${project.key}`), {
      data: { claude_signin: 'machine' },
    })
    expect(chose.ok()).toBe(true)
    // A registered project tests with `npm test`; the journeys' repository checks a file.
    const commands = (await (
      await request.get(appUrl(`/api/projects/${project.key}/test-commands`))
    ).json()) as { id: string; is_default: boolean }[]
    const patched = await request.patch(
      appUrl(
        `/api/projects/${project.key}/test-commands/${commands.find((c) => c.is_default)!.id}`,
      ),
      { data: { command: 'test -f src/retry.ts' } },
    )
    expect(patched.ok()).toBe(true)
  }
}

/**
 * A project and an approved task, set up through the API: the journeys that use it are about
 * what happens after approval, which the first journey already drives through the page.
 */
export async function approvedTask(
  request: APIRequestContext,
  project: ProjectSetup,
  title: string,
): Promise<string> {
  await registerProject(request, project)
  const task = (await (
    await request.post(appUrl(`/api/projects/${project.key}/tasks`), { data: { title } })
  ).json()) as { id: string; key: string }
  const spec = (await (
    await request.post(appUrl(`/api/tasks/${task.id}/specs`), { data: { body_md: SPEC } })
  ).json()) as { id: string }
  expect((await request.post(appUrl(`/api/specs/${spec.id}/approve`))).ok()).toBe(true)
  return task.key
}

/** A session of a hosted account, for what a journey sets up beside the page. */
export async function hostedSession(account: {
  email: string
  password: string
}): Promise<APIRequestContext> {
  const { baseURL } = runtime().hosted
  const api = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { origin: baseURL },
  })
  const { email, password } = account
  expect((await api.post('/api/auth/sign-in', { data: { email, password } })).ok()).toBe(true)
  return api
}

/** A queued delivery run started by the session's user. */
export async function queuedDelivery(
  api: APIRequestContext,
  key: string,
  title: string,
): Promise<{ id: string; key: string }> {
  const created = await api.post(`/api/projects/${key}/tasks`, { data: { title } })
  const task = (await created.json()) as { id: string; key: string }
  const saved = await api.post(`/api/tasks/${task.id}/specs`, { data: { body_md: SPEC } })
  const spec = (await saved.json()) as { id: string }
  expect((await api.post(`/api/specs/${spec.id}/approve`)).ok()).toBe(true)
  return task
}

/** What a runner holding `key` sends, on a route of its own. */
export async function asRunner(key: string, path: 'heartbeat' | 'claim'): Promise<unknown> {
  const api = await playwrightRequest.newContext({ baseURL: runtime().hosted.baseURL })
  const data =
    path === 'heartbeat'
      ? { runner_id: 'journey', run_ids: [] }
      : { runner_id: 'journey', wait_ms: 0 }
  const answer = await api.post(`/api/runner/${path}`, {
    headers: { authorization: `Bearer ${key}` },
    data,
  })
  expect(answer.ok()).toBe(true)
  const body = (await answer.json()) as unknown
  await api.dispose()
  return body
}

export async function signInByKeyboard(
  page: Page,
  account: { email: string; password: string },
): Promise<void> {
  await page.goto(`${runtime().hosted.baseURL}/`)
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible()
  for (const [label, text] of [
    ['Email', account.email],
    ['Password', account.password],
  ] as const) {
    await tabTo(page, page.getByLabel(label, { exact: true }))
    await page.keyboard.type(text)
  }
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
}
