import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import type { APIRequestContext, Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { appUrl, registerProject, WCAG_TAGS } from './helpers'

// The mockup page in states the real server cannot reach without the network, with its API mocked:
// a round whose variants approximate a kit, one whose variants do not, a round in flight, a
// failed round and a long title.
const NOTICE =
  "Approximates kit-a 1.2.3: drawn from the kit's registry entry and the session's knowledge, not from its source."
const KIT = {
  kind: 'kit',
  name: 'kit-a',
  registry: 'npm',
  source: 'suggested',
  version: '1.2.3',
  deprecated: 'no',
}

const variant = (label: string, approximates: boolean) => ({
  id: crypto.randomUUID(),
  label,
  states: ['Default'],
  kit_gaps: [],
  approximates,
  characters: 40,
})
const round = (
  number: number,
  status: string,
  variants: ReturnType<typeof variant>[],
  reason: string | null = null,
) => ({
  id: crypto.randomUUID(),
  number,
  note: number === 1 ? null : 'Move the note.',
  based_on_variant_id: null,
  run: { id: crypto.randomUUID(), status, reason },
  variants,
})

function repository(): string {
  const path = mkdtempSync(join(tmpdir(), 'mockups-pages-repo-'))
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'git@github.com:owner/mocks.git'])
  return path
}

async function mockMockup(page: Page, request: APIRequestContext, detail: object) {
  await registerProject(request, {
    key: 'MCK',
    name: 'Mocks',
    path: repository(),
    repo: 'owner/mocks',
  })
  await page.route('**/api/stream', (route) =>
    route.fulfill({ contentType: 'text/event-stream', body: 'retry: 600000\n\n' }),
  )
  await page.route('**/api/projects/MCK/tasks', (route) =>
    route.fulfill({ json: { project: { name: 'Mocks' }, tasks: [] } }),
  )
  await page.route('**/api/projects/MCK/mockups', (route) =>
    route.fulfill({ json: { kit: null, requests: [], suggestions: [], mockups: [], helps: [] } }),
  )
  await page.route('**/api/projects/MCK/mockups/1', (route) => route.fulfill({ json: detail }))
  await page.route('**/api/projects/MCK/mockups/1/variants/*', (route) =>
    route.fulfill({
      json: { html: '<p>Page</p>', states: ['Default'], kit_gaps: [], approximates: false },
    }),
  )
}

const mockup = (title: string, rounds: object[], extra: object = {}) => ({
  id: crypto.randomUUID(),
  number: 1,
  title,
  brief: 'A settings page.',
  state: 'open',
  kit: KIT,
  picked_variant_id: null,
  filed_task: null,
  rounds,
  ...extra,
})

async function expectAccessibleAround(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(WCAG_TAGS)
    .include('h1')
    .include('[role="radiogroup"]')
    .include('ul[aria-label^="States of"]')
    .analyze()
  expect(violations).toEqual([])
}

test('only the round whose variants approximate a kit shows the notice, once, above them', async ({
  page,
  request,
}) => {
  await mockMockup(
    page,
    request,
    mockup('Run limit settings', [
      round(1, 'succeeded', [variant('One', true), variant('Two', true), variant('Three', true)]),
      round(2, 'succeeded', [variant('Four', false), variant('Five', false)]),
    ]),
  )
  await page.goto(appUrl('/p/MCK/mockups/1'))
  await expect(page.getByRole('heading', { level: 3, name: 'One' })).toBeVisible()
  await expect(page.getByText(NOTICE)).toHaveCount(1)
  const first = page.getByRole('region', { name: 'Round 1' })
  await expect(first.getByText(NOTICE)).toBeVisible()
  await expect(page.getByRole('region', { name: 'Round 2' }).getByText('Approximates')).toHaveCount(
    0,
  )
  const [notice, one] = await Promise.all([
    first.getByText(NOTICE).boundingBox(),
    page.getByRole('heading', { level: 3, name: 'One' }).boundingBox(),
  ])
  expect(notice!.y).toBeLessThan(one!.y)
  await expectAccessibleAround(page)
})

test('a round in flight, a failed round and a long title render', async ({ page, request }) => {
  const long =
    'A settings page for the board where the owner sets how many runs go at once '.repeat(3)
  await mockMockup(
    page,
    request,
    mockup(long, [round(1, 'failed', [], 'the runner was lost'), round(2, 'running', [])]),
  )
  await page.goto(appUrl('/p/MCK/mockups/1'))
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'A settings page for the board',
  )
  await expect(page.getByText('Failed', { exact: true })).toBeVisible()
  await expect(page.getByText('the runner was lost')).toBeVisible()
  await expect(page.getByText('The session is drawing.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Draw another round' })).toBeDisabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
  await expectAccessibleAround(page)
})

// A session saves its variants before its run ends, so the server answers them for a while beside
// a run in flight. The page offers them only once the run has ended.
test('the variants of a round in flight are not offered, and those of an ended round stay', async ({
  page,
  request,
}) => {
  await mockMockup(
    page,
    request,
    mockup('Run limit settings', [
      round(1, 'succeeded', [variant('One', false), variant('Two', false)]),
      round(2, 'running', [variant('Three', false), variant('Four', false)]),
    ]),
  )
  await page.goto(appUrl('/p/MCK/mockups/1'))
  await expect(page.getByRole('heading', { level: 3, name: 'One' })).toBeVisible()
  await expect(page.getByText('The session is drawing.')).toBeVisible()
  await expect(page.getByRole('heading', { level: 3, name: 'Three' })).toHaveCount(0)
  const picks = page.getByRole('radiogroup', { name: 'Picked variant' })
  await expect(picks.getByRole('radio')).toHaveCount(2)
  await expect(picks.getByRole('radio', { name: 'One' })).toBeEnabled()
  // Help is not offered while a round is drawn, so its button does not say it is.
  await expect(page.getByRole('button', { name: 'Suggest how to settle' })).toBeDisabled()
  await expectAccessibleAround(page)
})

test('the variants of a round that failed after saving are still offered', async ({
  page,
  request,
}) => {
  await mockMockup(
    page,
    request,
    mockup('Run limit settings', [
      round(1, 'failed', [variant('One', false), variant('Two', false)], 'the runner was lost'),
    ]),
  )
  await page.goto(appUrl('/p/MCK/mockups/1'))
  await expect(page.getByRole('heading', { level: 3, name: 'One' })).toBeVisible()
  await expect(
    page.getByRole('radiogroup', { name: 'Picked variant' }).getByRole('radio'),
  ).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'File in MCK' })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Suggest how to settle' })).toBeDisabled()
})
