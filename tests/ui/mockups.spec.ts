import { expect, test } from './fixtures'
import type { Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { appUrl, registerProject, runtime, tabTo, WCAG_TAGS } from './helpers'

// The Mockups pages, driven against the real server and runner with a scripted session. One
// project holds every mockup, so the journeys run in order: the first sees the empty page.
test.describe.configure({ mode: 'serial' })

const RUN = { timeout: 60_000 }
const draft = () => ({ key: 'DFT', name: 'Drafts', path: runtime().draftPath, repo: 'owner/draft' })
const POLICY =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">'
const LABELS = ['Single column', 'Two columns', 'A table']

const status = (page: Page) => page.locator('.announce[role="status"]')
const problem = (page: Page) => page.locator('.announce[role="alert"]')

/** axe cannot scan inside a sandboxed frame, so it names what is around the frames. */
async function expectAccessibleAround(page: Page, selectors: string[]) {
  let builder = new AxeBuilder({ page }).withTags(WCAG_TAGS)
  for (const selector of selectors) builder = builder.include(selector)
  expect((await builder.analyze()).violations).toEqual([])
}

async function draw(page: Page, brief: string, kit: string) {
  await page.getByRole('textbox', { name: 'What should the mockup show?' }).fill(brief)
  await page.getByRole('radio', { name: kit }).check()
  await page.getByRole('button', { name: 'Draw mockup' }).click()
}

test('Suggest kits shows the sections, disables while it runs and lists the kits', async ({
  page,
  request,
}) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  await expect(
    page.getByRole('heading', { level: 1, name: 'Mockups for DFT · Drafts' }),
  ).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'Kit' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'New mockup' })).toBeVisible()
  await expect(page.getByText('No mockups yet')).toBeVisible()
  await expect(page.getByText('No kit chosen.')).toBeVisible()

  const suggest = page.getByRole('button', { name: 'Suggest kits' })
  await suggest.click()
  await expect(suggest).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Draw mockup' })).toBeDisabled()
  await expect(status(page)).toHaveText('Looking for kits (Request 1)…', RUN)
  await expect(status(page)).toHaveText('Kit request 1 proposed 3 kits.', RUN)
  for (const name of ['kit-one', 'kit-two', 'kit-three']) {
    await expect(
      page.getByRole('heading', { level: 3, name: new RegExp(`^${name}`) }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: `Use ${name}` })).toBeVisible()
  }
  await expect(page.getByRole('button', { name: 'Suggest how to choose' })).toBeVisible()
  await expectAccessible(page)
})

async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
  expect(violations).toEqual([])
}

test('a kit chosen for the project is the default of the next mockup', async ({
  page,
  request,
}) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  await page.getByRole('button', { name: 'Use kit-two' }).click()
  await expect(page.getByText('Mockups are drawn in')).toContainText('kit-two')
  await expect(
    page.getByRole('radio', { name: "Use the project's choice (kit-two)" }),
  ).toBeChecked()
  await page.getByRole('button', { name: 'Let the session find the kit' }).first().click()
  await expect(page.getByText('No kit chosen.')).toBeVisible()
})

test('a brief becomes a mockup with three variants in sandboxed frames', async ({
  page,
  request,
}) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  // A blank brief is an error tied to its field, and focus goes there.
  await page.getByRole('button', { name: 'Draw mockup' }).click()
  const brief = page.getByRole('textbox', { name: 'What should the mockup show?' })
  await expect(brief).toBeFocused()
  await expect(brief).toHaveAttribute('aria-invalid', 'true')

  await draw(page, 'Settings screen\nA page to set the run limit.', 'Plain HTML')
  const heading = page.getByRole('heading', { level: 1, name: 'Settings screen' })
  await expect(heading).toBeFocused(RUN)
  await expect(page.getByRole('heading', { level: 2, name: 'Round 1' })).toBeVisible()
  for (const label of LABELS) {
    await expect(page.getByRole('heading', { level: 3, name: label })).toBeVisible(RUN)
    const frame = page.locator(`iframe[title="${label}"]`)
    await expect(frame).toHaveAttribute('sandbox', '')
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(await frame.getAttribute('srcdoc')).toMatch(
      new RegExp(`^${POLICY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    )
  }
  await expect(page.getByRole('list', { name: 'Kit gaps of Single column' })).toContainText(
    'A stepper with a unit label',
  )
  await expect(page.getByText('Approximates', { exact: false })).toHaveCount(0)
  await expectAccessibleAround(page, [
    'h1',
    '[role="radiogroup"]',
    'ul[aria-label^="States of"]',
    'ul[aria-label^="Kit gaps of"]',
  ])
})

test('another round needs a pick, takes a note and keeps focus in the field', async ({
  page,
  request,
}) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups/1'))
  await expect(page.getByRole('heading', { level: 3, name: 'Two columns' })).toBeVisible(RUN)
  const note = page.getByRole('textbox', { name: 'What should change?' })
  const another = page.getByRole('button', { name: 'Draw another round' })
  await note.fill('Put the note under the number.')
  await another.click()
  await expect(page.getByText('Pick the variant to change first.')).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: 'Picked variant' })).toBeFocused()

  await page.getByRole('radio', { name: 'Two columns' }).check()
  await expect(status(page)).toHaveText('Picked Two columns.')
  await another.click()
  await expect(note).toBeFocused()
  await expect(another).toBeDisabled()
  await expect(status(page)).toHaveText('Drawing Round 2 of Mockup 1…', RUN)
  await expect(page.getByRole('heading', { level: 2, name: 'Round 2' })).toBeVisible()
  await expect(status(page)).toHaveText('Round 2 of Mockup 1 has 2 variants.', RUN)
  await expect(another).toBeEnabled()
})

test('a round that saved nothing fails, and the next round redraws from the brief', async ({
  page,
  request,
}) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  await draw(page, 'Silent screen\nNothing will be saved.', 'Plain HTML')
  await expect(page.getByRole('heading', { level: 1, name: 'Silent screen' })).toBeFocused(RUN)
  await expect(problem(page)).toHaveText(/Mockup run \d+ failed: the session saved nothing\./, RUN)
  await expect(problem(page)).toBeFocused()
  await expect(page.getByText('Failed', { exact: true })).toBeVisible()
  await expect(
    page.getByText('No variants were saved. The next round redraws from the brief and your note.'),
  ).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: 'Picked variant' })).toHaveCount(0)
  await expectAccessible(page)
  await page.getByRole('textbox', { name: 'What should change?' }).fill('Same brief, fewer fields.')
  await page.getByRole('button', { name: 'Draw another round' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Round 2' })).toBeVisible(RUN)
  await expect(page.getByRole('heading', { level: 3, name: 'Single column' })).toBeVisible(RUN)
})

test('a picked variant is filed as a task, and the page offers nothing more', async ({
  page,
  request,
}) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  await draw(page, 'Filed screen\nA page to file.', 'Plain HTML')
  await expect(page.getByRole('heading', { level: 3, name: 'Two columns' })).toBeVisible(RUN)
  await page.getByRole('radio', { name: 'Two columns' }).check()
  await expect(status(page)).toHaveText('Picked Two columns.')
  await page.getByRole('button', { name: 'File in DFT' }).click()
  await expect(status(page)).toHaveText(/^Filed DFT-\d+ from Mockup \d+\.$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Filed screen' })).toBeFocused()
  await expect(page.getByRole('link', { name: /^DFT-\d+$/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /^(Keep|Dismiss|File in DFT)$/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Draw another round' })).toHaveCount(0)
  await expectAccessibleAround(page, ['h1', '[role="radiogroup"]'])

  await page.goto(appUrl('/p/DFT'))
  await expect(page.getByText('Filed screen').first()).toBeVisible()
})

test('help recommends for a mockup and for the kits', async ({ page, request }) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  // The kits help advises on the newest succeeded kits run.
  await page.getByRole('button', { name: 'Suggest how to choose' }).click()
  await expect(status(page)).toHaveText('Suggestion for kits is ready.', RUN)
  await expect(page.getByText('No kit is adopted yet.')).toBeVisible()
  await expect(page.getByText('Whether a kit is wanted.')).toBeVisible()

  await draw(page, 'Helped screen\nA page to get help on.', 'Plain HTML')
  await expect(page.getByRole('heading', { level: 3, name: 'Single column' })).toBeVisible(RUN)
  await page.getByRole('radio', { name: 'Single column' }).check()
  await page.getByRole('button', { name: 'Suggest how to settle' }).click()
  await expect(status(page)).toHaveText(/^Suggestion for Mockup \d+ is ready\.$/, RUN)
  await expect(page.getByText('It matches the brief.')).toBeVisible()
  await expect(page.getByText('The kit was not read.')).toBeVisible()
})

/** From the brief to the mockup's page by keyboard: Tab to each control, arrows within the radios. */
async function drawByKeyboard(page: Page, brief: string, title: string) {
  await tabTo(page, page.getByRole('textbox', { name: 'What should the mockup show?' }))
  await page.keyboard.type(brief)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('radio', { name: 'Let the session find the kit' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  const plain = page.getByRole('radio', { name: 'Plain HTML' })
  await expect(plain).toBeFocused()
  await expect(plain).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Draw mockup' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeFocused(RUN)
}

test('the flow works by keyboard alone, with focus where it belongs', async ({ page, request }) => {
  await registerProject(request, draft())
  await page.goto(appUrl('/p/DFT/mockups'))
  const note = page.getByRole('textbox', { name: 'What should change?' })
  const another = page.getByRole('button', { name: 'Draw another round' })
  const picks = page.getByRole('radiogroup', { name: 'Picked variant' })

  // Kits are suggested. The button is disabled meanwhile, which drops its focus, but the owner's
  // place is kept: the next Tab goes on from it, to the first kit.
  const suggest = page.getByRole('button', { name: 'Suggest kits' })
  await tabTo(page, suggest)
  await page.keyboard.press('Enter')
  await expect(suggest).toBeDisabled()
  await expect(status(page)).toHaveText(/^Kit request \d+ proposed 3 kits\.$/, RUN)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Use kit-one' })).toBeFocused()

  // A first round that saves nothing: its failure takes focus, and the next round redraws.
  await drawByKeyboard(page, 'Keyboard silent\nNothing at first.', 'Keyboard silent')
  await expect(problem(page)).toHaveText(/Mockup run \d+ failed: the session saved nothing\./, RUN)
  await expect(problem(page)).toBeFocused()
  await expect(picks).toHaveCount(0)
  await tabTo(page, note)
  await page.keyboard.type('Same brief, fewer fields.')
  await page.keyboard.press('Tab')
  await expect(another).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(note).toBeFocused()
  await expect(status(page)).toHaveText(/^Round 2 of Mockup \d+ has 2 variants\.$/, RUN)
  await expect(note).toBeFocused()

  // Back to the list, and a mockup that draws.
  await tabTo(page, page.getByRole('main').getByRole('link', { name: 'Mockups', exact: true }))
  await page.keyboard.press('Enter')
  await expect(
    page.getByRole('heading', { level: 1, name: 'Mockups for DFT · Drafts' }),
  ).toBeFocused()
  await drawByKeyboard(page, 'Keyboard screen\nBy keyboard.', 'Keyboard screen')
  await expect(status(page)).toHaveText(/^Round 1 of Mockup \d+ has 3 variants\.$/, RUN)

  // Another round with no pick sends focus to the group; the pick is one Tab and Space away.
  await tabTo(page, note)
  await page.keyboard.type('Put the note under the number.')
  await page.keyboard.press('Tab')
  await expect(another).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByText('Pick the variant to change first.')).toBeVisible()
  await expect(picks).toBeFocused()
  await page.keyboard.press('Tab')
  const first = picks.getByRole('radio', { name: 'Single column' })
  await expect(first).toBeFocused()
  await page.keyboard.press('Space')
  await expect(status(page)).toHaveText('Picked Single column.')
  await expect(first).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(note).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(another).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(note).toBeFocused()
  await expect(another).toBeDisabled()
  await expect(status(page)).toHaveText(/^Round 2 of Mockup \d+ has 2 variants\.$/, RUN)
  await expect(note).toBeFocused()

  // Filing ends on the heading, with the task's link and nothing left to settle.
  const file = page.getByRole('button', { name: 'File in DFT' })
  await tabTo(page, file)
  await page.keyboard.press('Enter')
  await expect(status(page)).toHaveText(/^Filed DFT-\d+ from Mockup \d+\.$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Keyboard screen' })).toBeFocused()
  await expect(file).toHaveCount(0)
  await tabTo(page, page.getByRole('link', { name: /^DFT-\d+$/ }))
})
