import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { appUrl, expectAccessible, registerProject, runtime, WCAG_TAGS } from './helpers'

// AIDP-377: a spec version's prototype is shown in a sandboxed frame at the spec gate and on the
// Spec tab. The scripted spec-writer saves a spec and a prototype; a redraft saves only a spec.
const RUN = { timeout: 60_000 }
const draft = () => ({ key: 'DFT', name: 'Drafts', path: runtime().draftPath, repo: 'owner/draft' })
const POLICY =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">'

async function draftedTask(page: Page, request: Parameters<typeof registerProject>[0]) {
  await registerProject(request, draft())
  const task = (await (
    await request.post(appUrl('/api/projects/DFT/tasks'), {
      data: { title: 'Prototype a screen', description_md: 'Show a retry banner.' },
    })
  ).json()) as { id: string; key: string }
  await request.post(appUrl(`/api/tasks/${task.id}/actions/draft-spec`))
  await page.goto(appUrl('/p/DFT'))
  // Open the card once the run is over, so the page was saved before the card asks for it.
  await page
    .getByRole('region', { name: 'Spec review' })
    .getByRole('link', { name: new RegExp(`^${task.key} `) })
    .click(RUN)
  const card = page.getByRole('dialog', { name: 'Prototype a screen' })
  await expect(card.getByText(`${task.key} · Spec review`)).toBeVisible(RUN)
  return { card, key: task.key }
}

test('a prototype shows at the gate and on the Spec tab, in a sandboxed frame, by keyboard', async ({
  page,
  request,
}) => {
  const { card } = await draftedTask(page, request)
  const approvals = card.getByRole('tabpanel', { name: 'Approvals' })

  for (const [tab, level] of [
    ['Approvals', 4],
    ['Spec', 3],
  ] as const) {
    await card.getByRole('tab', { name: tab }).click()
    const panel = card.getByRole('tabpanel', { name: tab })
    const heading = panel.getByRole('heading', { level, name: 'Prototype v1' })
    await expect(heading).toBeVisible(RUN)
    const lint = panel.getByRole('heading', { name: 'Lint' })
    const [headingY, lintY] = await Promise.all([heading.boundingBox(), lint.boundingBox()])
    expect(headingY!.y).toBeLessThan(lintY!.y)

    const frame = panel.locator('iframe[title="Prototype v1"]')
    await expect(frame).toHaveAttribute('sandbox', '')
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(await frame.getAttribute('srcdoc')).toMatch(
      new RegExp(`^${POLICY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    )
    await expect(panel.getByRole('list', { name: 'States of Prototype v1' })).toContainText('Error')
    await expect(panel.getByRole('list', { name: 'Kit gaps of Prototype v1' })).toContainText(
      'A banner that counts down',
    )

    // Tab reaches the checked 1280 px radio; the arrow switches width; the next Tab is the frame.
    const wide = panel.getByRole('radio', { name: '1280 px' })
    await wide.focus()
    await expect(wide).toBeChecked()
    await page.keyboard.press('ArrowDown')
    const narrow = panel.getByRole('radio', { name: '360 px' })
    await expect(narrow).toBeFocused()
    await expect(narrow).toBeChecked()
    await expect(frame).toHaveCSS('width', '360px')
    await page.keyboard.press('Tab')
    expect(await frame.evaluate((el) => el === document.activeElement)).toBe(true)
    await wide.check()
    await expect(frame).toHaveCSS('width', '1280px')

    // axe cannot scan inside the sandboxed frame: no script runs there, and AxeBuilder errors on
    // it (browserContext.newPage fails) instead of skipping it. So the scan names what is around
    // the frame, with no exclude: the tabs, the heading, the width choice and the two lists. The
    // frame's own content is not scanned; the second journey scans the whole gate without it.
    const { violations } = await new AxeBuilder({ page })
      .withTags(WCAG_TAGS)
      .include('[role="tablist"]')
      .include(`#${await heading.getAttribute('id')}`)
      .include('[role="radiogroup"]')
      .include('ul[aria-label$="of Prototype v1"]')
      .analyze()
    expect(violations).toEqual([])
  }
  await expect(approvals).toBeHidden()
})

test('a redraft with no prototype says the earlier version had one, and Approve spec stays on', async ({
  page,
  request,
}) => {
  const { card } = await draftedTask(page, request)
  await card.getByRole('tab', { name: 'Approvals' }).click()
  const approvals = card.getByRole('tabpanel', { name: 'Approvals' })
  await approvals.getByRole('textbox', { name: 'What to change' }).fill('Reword the goal.')
  await approvals.getByRole('button', { name: 'Send answer' }).click()
  await expect(approvals.getByRole('heading', { name: 'Spec v2' })).toBeVisible(RUN)
  await expect(approvals.getByText('Spec v2 has no prototype; v1 had one.')).toBeVisible()
  await expect(approvals.getByRole('heading', { name: /^Prototype v/ })).toHaveCount(0)
  await expect(approvals.getByRole('radio', { name: 'Approve spec', exact: true })).toBeEnabled()
  await expectAccessible(page)
})
