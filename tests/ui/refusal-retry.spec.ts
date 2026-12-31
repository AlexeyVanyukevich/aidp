import { expect, test } from './fixtures'
import { appUrl, approvedTask, expectAccessible, runtime } from './helpers'

// The runner's short retry waits are what make the card Blocked within this.
const BLOCKED = { timeout: 60_000 }

test('a run whose planner ends without a result is retried, then says why on its card', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000)
  const key = await approvedTask(
    request,
    { key: 'MUTE', name: 'Mute', path: runtime().mutePath, repo: 'owner/mute' },
    'Planner dies',
  )
  await page.goto(appUrl('/p/MUTE'))
  const blocked = page.getByRole('region', { name: 'Blocked' })
  await blocked.getByRole('link', { name: new RegExp(`^${key} `) }).click(BLOCKED)
  const card = page.getByRole('dialog', { name: 'Planner dies' })
  await expect(card.getByText(`${key} · Blocked`)).toBeVisible()
  await expect(card).toContainText(
    'The Claude Code process ended without a result during Plan, and its retries failed.',
  )
  await expectAccessible(page)
})
