import { expect, runnerAccounts, test } from './fixtures'
import {
  asRunner,
  expectAccessible,
  hostedSession,
  queuedDelivery,
  runtime,
  signInByKeyboard,
} from './helpers'

const LINE = 'Waiting for your runner: none that serves this project is connected.'

test('an open card says it waits for a runner, and follows one coming and going', async ({
  page,
  hostedServer,
}) => {
  void hostedServer
  const waiter = runnerAccounts.waiter!
  const session = await hostedSession(waiter)
  const task = await queuedDelivery(session, waiter.key, 'Waits for a runner')
  await signInByKeyboard(page, waiter)
  await page.goto(`${runtime().hosted.baseURL}/p/${waiter.key}/${task.id}`)
  const card = page.getByRole('dialog', { name: 'Waits for a runner' })
  const line = card.getByRole('paragraph').filter({ hasText: LINE })
  await expect(line).toBeVisible()
  await expectAccessible(page)

  const added = await session.post('/api/runners', { data: { name: 'spare', projects: 'all' } })
  const { key, runner } = (await added.json()) as { key: string; runner: { id: string } }
  await asRunner(key, 'heartbeat')
  await expect(line).toHaveCount(0)
  await expectAccessible(page)

  expect((await session.delete(`/api/runners/${runner.id}`)).ok()).toBe(true)
  await expect(line).toBeVisible()
  await expect(card.getByRole('status').filter({ hasText: LINE })).toHaveText(LINE)
  await expectAccessible(page)
  await session.dispose()
})
